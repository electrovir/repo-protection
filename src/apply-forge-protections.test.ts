// cspell:words forgejo gitea

import {assert} from '@augment-vir/assert';
import {createLogger, LogOutputType, type PartialWithUndefined} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {type AnyDuration} from 'date-vir';
import {ForgeType, RateLimitedError} from 'forge-adapter';
import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {
    applyForgeProtections,
    type ForgeRepo,
    type RepoAdjustment,
} from './apply-forge-protections.js';

function createRecordedConfirm(answer: boolean) {
    const messages: string[] = [];

    return {
        messages,
        async confirm(this: void, message: string) {
            messages.push(message);
            return await Promise.resolve(answer);
        },
    };
}

function createCapturedLog() {
    const lines: {
        output: LogOutputType;
        text: string;
    }[] = [];

    return {
        lines,
        log: createLogger(
            {
                [LogOutputType.Standard]({text}) {
                    lines.push({
                        output: LogOutputType.Standard,
                        text,
                    });
                },
                [LogOutputType.Error]({text}) {
                    lines.push({
                        output: LogOutputType.Error,
                        text,
                    });
                },
            },
            {
                omitColors: true,
            },
        ),
    };
}

const repos: ForgeRepo[] = [
    {
        owner: 'example-owner',
        name: 'first-repo',
    },
    {
        owner: 'example-owner',
        name: 'second-repo',
    },
];

function createStateFilePath() {
    return join(tmpdir(), 'repo-protection-test', `${randomUUID()}.json`);
}

/**
 * Starts `applyForgeProtections` on a GitHub protection that lists `repos` (or only the first
 * `repoCount` of them) and returns the captured output alongside the run. Each call gets a fresh
 * state file unless `stateFilePath` is given.
 */
function startProtections({
    adjustments,
    forgeType = ForgeType.Github,
    repoCount = repos.length,
    repoLimit,
    isCancelled,
    waitBetweenAdjustments = {
        milliseconds: 0,
    },
    stateFilePath = createStateFilePath(),
}: Readonly<
    {
        adjustments: ReadonlyArray<RepoAdjustment<unknown, ForgeRepo>>;
    } & PartialWithUndefined<{
        forgeType: ForgeType;
        repoCount: number;
        repoLimit: number;
        isCancelled: boolean;
        waitBetweenAdjustments: AnyDuration;
        stateFilePath: string;
    }>
>) {
    const capturedLog = createCapturedLog();
    const recordedConfirm = createRecordedConfirm(!isCancelled);

    return {
        lines: capturedLog.lines,
        confirmMessages: recordedConfirm.messages,
        run: applyForgeProtections({
            forgeType,
            protections: {
                [ForgeType.Github]: {
                    createForge() {
                        return 'fake-forge';
                    },
                    async listRepos() {
                        return await Promise.resolve(repos.slice(0, repoCount));
                    },
                    adjustments,
                },
                [ForgeType.Gitlab]: undefined,
                [ForgeType.Gitea]: undefined,
                [ForgeType.Forgejo]: undefined,
            },
            log: capturedLog.log,
            confirm: recordedConfirm.confirm,
            waitBetweenAdjustments,
            repoLimit,
            stateFilePath,
        }),
    };
}

describe(applyForgeProtections.name, () => {
    it('applies every adjustment to every repo and logs what changed', async () => {
        const applied: string[] = [];
        const protections = startProtections({
            adjustments: [
                {
                    name: 'first adjustment',
                    async apply({forge, repo, logChange}) {
                        applied.push(`${String(forge)} first ${repo.name}`);
                        if (repo.name === 'first-repo') {
                            logChange('changed first');
                            logChange('changed again');
                        }
                        await Promise.resolve();
                    },
                },
                {
                    name: 'second adjustment',
                    async apply({forge, repo}) {
                        applied.push(`${String(forge)} second ${repo.name}`);
                        await Promise.resolve();
                    },
                },
            ],
        });
        await protections.run;

        assert.deepEquals(
            {
                applied,
                confirmMessages: protections.confirmMessages,
                lines: protections.lines,
            },
            {
                applied: [
                    'fake-forge first first-repo',
                    'fake-forge second first-repo',
                    'fake-forge first second-repo',
                    'fake-forge second second-repo',
                ],
                confirmMessages: [
                    'Protect 2 GitHub repos?',
                ],
                lines: [
                    {
                        output: LogOutputType.Standard,
                        text: '[1/2] example-owner/first-repo',
                    },
                    {
                        output: LogOutputType.Standard,
                        text: '  ✔ changed first',
                    },
                    {
                        output: LogOutputType.Standard,
                        text: '  ✔ changed again',
                    },
                    {
                        output: LogOutputType.Standard,
                        text: '[2/2] example-owner/second-repo',
                    },
                    {
                        output: LogOutputType.Standard,
                        text: '  already protected',
                    },
                ],
            },
        );
    });

    it('keeps applying after a failed adjustment and never calls that repo protected', async () => {
        const applied: string[] = [];
        const protections = startProtections({
            repoCount: 1,
            adjustments: [
                {
                    name: 'failing adjustment',
                    async apply() {
                        await Promise.reject(new Error('Not allowed.'));
                    },
                },
                {
                    name: 'unchanged adjustment',
                    async apply({repo}) {
                        applied.push(repo.name);
                        await Promise.resolve();
                    },
                },
            ],
        });
        await protections.run;

        assert.deepEquals(
            {
                applied,
                lines: protections.lines,
            },
            {
                applied: [
                    'first-repo',
                ],
                lines: [
                    {
                        output: LogOutputType.Standard,
                        text: '[1/1] example-owner/first-repo',
                    },
                    {
                        output: LogOutputType.Error,
                        text: '  ✘ failing adjustment: Not allowed.',
                    },
                ],
            },
        );
    });

    it('waits before each adjustment', async () => {
        const startTimes: number[] = [];
        const protections = startProtections({
            repoCount: 1,
            waitBetweenAdjustments: {
                milliseconds: 20,
            },
            adjustments: [
                'first',
                'second',
            ].map((name) => {
                return {
                    name,
                    async apply() {
                        startTimes.push(performance.now());
                        await Promise.resolve();
                    },
                };
            }),
        });
        await protections.run;

        assert.isLengthExactly(startTimes, 2);
        /** Timers can fire a millisecond or so early relative to `performance.now()`. */
        assert.isAbove(startTimes[1] - startTimes[0], 15);
    });

    it('stops the whole run on a rate limit', async () => {
        const applied: string[] = [];

        await assert.throws(
            startProtections({
                adjustments: [
                    {
                        name: 'rate limited adjustment',
                        async apply({repo}) {
                            applied.push(repo.name);
                            await Promise.reject(
                                new RateLimitedError({
                                    message: 'Rate limited.',
                                    resetAt: undefined,
                                }),
                            );
                        },
                    },
                ],
            }).run,
            {
                matchConstructor: RateLimitedError,
            },
        );

        assert.deepEquals(applied, [
            'first-repo',
        ]);
    });

    it('only protects the first repos up to the limit', async () => {
        const applied: string[] = [];
        const protections = startProtections({
            repoLimit: 1,
            adjustments: [
                {
                    name: 'adjustment',
                    async apply({repo}) {
                        applied.push(repo.name);
                        await Promise.resolve();
                    },
                },
            ],
        });
        await protections.run;

        assert.deepEquals(
            {
                applied,
                confirmMessages: protections.confirmMessages,
            },
            {
                applied: [
                    'first-repo',
                ],
                confirmMessages: [
                    'Protect 1 GitHub repo?',
                ],
            },
        );
    });

    it('skips repos an earlier run finished and retries the rest', async () => {
        const stateFilePath = createStateFilePath();
        const applied: string[] = [];
        const adjustments: RepoAdjustment<unknown, ForgeRepo>[] = [
            {
                name: 'adjustment',
                async apply({repo}) {
                    applied.push(repo.name);
                    if (repo.name === 'second-repo' && applied.length === 2) {
                        await Promise.reject(new Error('Not allowed.'));
                    }
                    await Promise.resolve();
                },
            },
        ];

        await startProtections({
            adjustments,
            stateFilePath,
        }).run;
        const secondRun = startProtections({
            adjustments,
            stateFilePath,
        });
        await secondRun.run;

        assert.deepEquals(
            {
                applied,
                confirmMessages: secondRun.confirmMessages,
                firstLine: secondRun.lines[0],
                hasStateFile: existsSync(stateFilePath),
            },
            {
                applied: [
                    'first-repo',
                    'second-repo',
                    'second-repo',
                ],
                confirmMessages: [
                    'Protect 1 GitHub repo?',
                ],
                firstLine: {
                    output: LogOutputType.Standard,
                    text: `Skipping 1 finished by an earlier run. Delete '${stateFilePath}' to redo them.`,
                },
                hasStateFile: false,
            },
        );
    });

    it('keeps finished repos after a rate limit stops the run', async () => {
        const stateFilePath = createStateFilePath();

        await assert.throws(
            startProtections({
                stateFilePath,
                adjustments: [
                    {
                        name: 'adjustment',
                        async apply({repo}) {
                            if (repo.name === 'second-repo') {
                                await Promise.reject(
                                    new RateLimitedError({
                                        message: 'Rate limited.',
                                        resetAt: undefined,
                                    }),
                                );
                            }
                            await Promise.resolve();
                        },
                    },
                ],
            }).run,
            {
                matchConstructor: RateLimitedError,
            },
        );
        const secondRun = startProtections({
            stateFilePath,
            adjustments: [],
        });
        await secondRun.run;

        assert.deepEquals(secondRun.confirmMessages, [
            'Protect 1 GitHub repo?',
        ]);
    });

    it('limits only the unfinished repos', async () => {
        const stateFilePath = createStateFilePath();
        const applied: string[] = [];
        const adjustments: RepoAdjustment<unknown, ForgeRepo>[] = [
            {
                name: 'adjustment',
                async apply({repo}) {
                    applied.push(repo.name);
                    await Promise.resolve();
                },
            },
        ];

        await startProtections({
            adjustments,
            stateFilePath,
            repoLimit: 1,
        }).run;
        await startProtections({
            adjustments,
            stateFilePath,
            repoLimit: 1,
        }).run;

        assert.deepEquals(
            {
                applied,
                hasStateFile: existsSync(stateFilePath),
            },
            {
                applied: [
                    'first-repo',
                    'second-repo',
                ],
                hasStateFile: false,
            },
        );
    });

    it('rejects an invalid state file', async () => {
        const stateFilePath = createStateFilePath();
        await mkdir(dirname(stateFilePath), {
            recursive: true,
        });
        await writeFile(stateFilePath, '{"finishedRepos": 5}');

        await assert.throws(
            startProtections({
                stateFilePath,
                adjustments: [],
            }).run,
            {
                matchMessage: `Failed to read the run state in '${stateFilePath}'. Delete it to start over`,
            },
        );
        await rm(stateFilePath);
    });

    it('changes nothing when the user cancels', async () => {
        const applied: string[] = [];

        await assert.throws(
            startProtections({
                isCancelled: true,
                adjustments: [
                    {
                        name: 'adjustment',
                        async apply({repo}) {
                            applied.push(repo.name);
                            await Promise.resolve();
                        },
                    },
                ],
            }).run,
            {
                matchMessage: 'Cancelled before changing any repos.',
            },
        );

        assert.isLengthExactly(applied, 0);
    });

    it('rejects a forge with no protection configured', async () => {
        await assert.throws(
            startProtections({
                forgeType: ForgeType.Gitlab,
                adjustments: [],
            }).run,
            {
                matchMessage: 'No protection is configured for GitLab.',
            },
        );
    });
});
