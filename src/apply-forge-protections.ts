// cspell:words forgejo gitea

import {
    awaitedForEach,
    extractErrorMessage,
    wait,
    type Logger,
    type PartialWithUndefined,
} from '@augment-vir/common';
import {type AnyDuration} from 'date-vir';
import {ForgeType, RateLimitedError} from 'forge-adapter';
import {existsSync} from 'node:fs';
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';
import {assertValidShape, defineShape} from 'object-shape-tester';

/** The fields every forge's repos share, used to name a repo in logs. */
export type ForgeRepo = {
    owner: string;
    name: string;
};

/** One setting to enforce on every repo of a forge. */
export type RepoAdjustment<Forge, Repo extends ForgeRepo> = {
    /** Names this adjustment in logs and failure messages. */
    name: string;
    /**
     * Calls `logChange` right after each change it makes, so a later throw can't hide changes that
     * already happened. Never calls it when the repo already matches. A throw fails only this
     * adjustment for this repo, except a `RateLimitedError`, which stops the whole run.
     */
    apply(
        params: Readonly<{forge: Forge; repo: Repo; logChange: (change: string) => void}>,
    ): Promise<void>;
};

/** How to protect every repo the current user owns on one forge. */
export type ForgeProtection<Forge, Repo extends ForgeRepo> = {
    createForge(): Forge;
    listRepos(forge: Forge): Promise<Repo[]>;
    /** Applied to each repo in order. */
    adjustments: ReadonlyArray<Readonly<RepoAdjustment<Forge, Repo>>>;
};

const forgeNames: Readonly<Record<ForgeType, string>> = {
    [ForgeType.Github]: 'GitHub',
    [ForgeType.Gitlab]: 'GitLab',
    [ForgeType.Gitea]: 'Gitea',
    [ForgeType.Forgejo]: 'Forgejo',
};

const runStateShape = defineShape({
    finishedRepos: [
        '',
    ],
});

function formatRepoName(repo: Readonly<ForgeRepo>) {
    return `${repo.owner}/${repo.name}`;
}

async function readFinishedRepos(stateFilePath: string) {
    if (!existsSync(stateFilePath)) {
        return [];
    }
    try {
        const state: unknown = JSON.parse(await readFile(stateFilePath, 'utf8'));
        assertValidShape(state, runStateShape);
        return state.finishedRepos;
    } catch (error) {
        throw new Error(
            `Failed to read the run state in '${stateFilePath}'. Delete it to start over: ${extractErrorMessage(error)}`,
            {
                cause: error,
            },
        );
    }
}

/** Each forge's protection. `undefined` when that forge has none yet. */
export type ForgeProtections = Readonly<
    Record<ForgeType, Readonly<ForgeProtection<unknown, ForgeRepo>> | undefined>
>;

/**
 * Applies every adjustment to every repo on one forge, logging each repo's changes and failures as
 * it goes. A failed adjustment doesn't stop the run.
 *
 * Records each repo whose adjustments all succeed in `stateFilePath`, and skips those repos on the
 * next run, so a crashed or limited run can be re-run until every repo is finished. Deletes that
 * file once every repo is finished, so the run after that starts over.
 */
export async function applyForgeProtections({
    forgeType,
    protections,
    log,
    confirm,
    waitBetweenAdjustments,
    repoLimit,
    stateFilePath,
}: Readonly<
    {
        forgeType: ForgeType;
        protections: ForgeProtections;
        log: Logger;
        /** Asks the user to continue once the repos are listed. Resolves to `false` to cancel. */
        confirm: (message: string) => Promise<boolean>;
        /** Keeps a run over every repo under the forge's rate limits. */
        waitBetweenAdjustments: AnyDuration;
        /** A JSON file that keeps track of finished repos between runs. Created when missing. */
        stateFilePath: string;
    } & PartialWithUndefined<{
        /**
         * Only protects this many unfinished repos, from the start of the forge's repo list. `0`
         * means all.
         */
        repoLimit: number;
    }>
>) {
    const protection = protections[forgeType];
    if (!protection) {
        throw new Error(`No protection is configured for ${forgeNames[forgeType]}.`);
    }

    const forge = protection.createForge();
    const allRepos = await protection.listRepos(forge);
    const runState = {
        finishedRepos: await readFinishedRepos(stateFilePath),
    };
    const unfinishedRepos = allRepos.filter((repo) => {
        return !runState.finishedRepos.includes(formatRepoName(repo));
    });
    const repos = repoLimit ? unfinishedRepos.slice(0, repoLimit) : unfinishedRepos;

    const skippedCount = allRepos.length - unfinishedRepos.length;
    if (skippedCount) {
        log.info(
            `Skipping ${skippedCount} finished by an earlier run. Delete '${stateFilePath}' to redo them.`,
        );
    }

    if (
        !(await confirm(
            `Protect ${repos.length} ${forgeNames[forgeType]} ${repos.length === 1 ? 'repo' : 'repos'}?`,
        ))
    ) {
        throw new Error('Cancelled before changing any repos.');
    }

    await awaitedForEach(repos, async (repo, index) => {
        log.info(`[${index + 1}/${repos.length}] ${formatRepoName(repo)}`);

        const repoState = {
            isAlreadyProtected: true,
            hasFailure: false,
        };

        await awaitedForEach(protection.adjustments, async (adjustment) => {
            await wait(waitBetweenAdjustments);
            try {
                await adjustment.apply({
                    forge,
                    repo,
                    logChange(change) {
                        repoState.isAlreadyProtected = false;
                        log.faint(`  ✔ ${change}`);
                    },
                });
            } catch (error) {
                if (error instanceof RateLimitedError) {
                    throw error;
                }
                repoState.isAlreadyProtected = false;
                repoState.hasFailure = true;
                log.error(`  ✘ ${adjustment.name}: ${extractErrorMessage(error)}`);
            }
        });

        if (repoState.isAlreadyProtected) {
            log.faint('  already protected');
        }

        if (!repoState.hasFailure) {
            runState.finishedRepos = [
                ...runState.finishedRepos,
                formatRepoName(repo),
            ];
            await mkdir(dirname(stateFilePath), {
                recursive: true,
            });
            await writeFile(stateFilePath, JSON.stringify(runState, undefined, 4));
        }
    });

    if (
        allRepos.every((repo) => {
            return runState.finishedRepos.includes(formatRepoName(repo));
        })
    ) {
        await rm(stateFilePath, {
            force: true,
        });
    }
}
