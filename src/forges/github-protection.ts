import {check} from '@augment-vir/assert';
import {awaitedForEach, getObjectTypedKeys, HttpMethod, pickObjectKeys} from '@augment-vir/common';
import {AuthType, collectPages, GithubForge, undefinedIfNotFound} from 'forge-adapter';
import {
    defineShape,
    enumShape,
    nullableShape,
    optionalShape,
    unknownShape,
} from 'object-shape-tester';
import {type ForgeProtection, type ForgeRepo} from '../apply-forge-protections.js';
import defaultBranchProtectionRuleset from '../github-rulesets/default-branch-protection.json' with {type: 'json'};
import tagProtectionRuleset from '../github-rulesets/tag-protection.json' with {type: 'json'};

/** Who may open pull requests on a GitHub repo. */
export enum GithubPullRequestCreationPolicy {
    All = 'all',
    CollaboratorsOnly = 'collaborators_only',
}

/** Where GitHub Pages publishes from: a branch (`legacy`) or a GitHub Actions deployment. */
export enum GithubPagesBuildType {
    Legacy = 'legacy',
    Workflow = 'workflow',
}

/** What a `github-pages` environment branch policy matches: a branch name or a tag name. */
export enum GithubDeploymentBranchPolicyType {
    Branch = 'branch',
    Tag = 'tag',
}

/** The environment GitHub Pages deploys through. */
const pagesEnvironmentName = 'github-pages';

/** The most items GitHub returns per page. */
const githubPageSize = 100;

const githubRulesetShape = defineShape({
    name: '',
    target: '',
    enforcement: '',
    conditions: unknownShape(),
    rules: unknownShape(),
    bypass_actors: unknownShape(),
});

/**
 * Matched to a repo's existing rulesets by name, so re-running updates instead of duplicating. A
 * repo without a `package.json` has no tests to report, so requiring their status checks would
 * block every pull request.
 */
function createGithubRulesets(
    hasPackageJson: boolean,
): ReadonlyArray<Readonly<typeof githubRulesetShape.runtimeType>> {
    return [
        hasPackageJson
            ? defaultBranchProtectionRuleset
            : {
                  ...defaultBranchProtectionRuleset,
                  rules: defaultBranchProtectionRuleset.rules.filter(
                      (rule) => rule.type !== 'required_status_checks',
                  ),
              },
        tagProtectionRuleset,
    ];
}

/**
 * Rulesets this repo used to apply, deleted from every repo by name. `gh-pages` is obsolete because
 * Pages deploys from GitHub Actions now, so nothing pushed to that branch gets published. `dev
 * protection` is the default branch ruleset's old name.
 */
const obsoleteGithubRulesetNames: ReadonlyArray<string> = [
    'gh-pages',
    'dev protection',
];

/** A GitHub repo as listed for protection. */
export type GithubRepo = ForgeRepo & {
    pullRequestCreationPolicy: GithubPullRequestCreationPolicy | undefined;
    hasPages: boolean;
    defaultBranch: string;
    isPrivate: boolean;
};

async function listOwnedGithubRepos(forge: Readonly<GithubForge>) {
    const {items} = await collectPages({
        async fetchPage(page: number | undefined) {
            const currentPage = page ?? 1;
            const repos = await forge.rest({
                method: HttpMethod.Get,
                paths: [
                    'user',
                    'repos',
                ],
                search: {
                    affiliation: 'owner',
                    per_page: githubPageSize,
                    page: currentPage,
                },
                responseShape: defineShape([
                    {
                        name: '',
                        owner: {
                            login: '',
                        },
                        archived: false,
                        has_pages: false,
                        default_branch: '',
                        private: false,
                        pull_request_creation_policy: optionalShape(
                            enumShape(GithubPullRequestCreationPolicy),
                            {
                                alsoUndefined: true,
                            },
                        ),
                    },
                ]),
                isRetryable: true,
            });

            return {
                items: repos,
                nextCursor: repos.length < githubPageSize ? undefined : currentPage + 1,
            };
        },
    });

    return items;
}

function createRepoPaths(repo: Readonly<GithubRepo>) {
    return [
        'repos',
        repo.owner,
        repo.name,
    ];
}

/** Creates the ruleset, or updates the existing one when it differs. */
async function applyGithubRuleset({
    forge,
    rulesetsPaths,
    ruleset,
    existingRulesetId,
    logChange,
}: Readonly<{
    forge: GithubForge;
    rulesetsPaths: ReadonlyArray<string>;
    ruleset: Readonly<typeof githubRulesetShape.runtimeType>;
    existingRulesetId: number | undefined;
    logChange: (change: string) => void;
}>) {
    if (existingRulesetId == undefined) {
        await forge.rest({
            method: HttpMethod.Post,
            paths: rulesetsPaths,
            body: ruleset,
            responseShape: unknownShape(),
        });
        logChange(`created ruleset '${ruleset.name}'`);
        return;
    }

    const rulesetPaths = [
        ...rulesetsPaths,
        existingRulesetId,
    ];
    const existingRuleset = await forge.rest({
        method: HttpMethod.Get,
        paths: rulesetPaths,
        responseShape: githubRulesetShape,
        isRetryable: true,
    });

    if (check.jsonEquals(pickObjectKeys(existingRuleset, getObjectTypedKeys(ruleset)), ruleset)) {
        return;
    }

    await forge.rest({
        method: HttpMethod.Put,
        paths: rulesetPaths,
        body: ruleset,
        responseShape: unknownShape(),
    });
    logChange(`updated ruleset '${ruleset.name}'`);
}

/**
 * Makes GitHub Pages publish only from a GitHub Actions deployment on the default branch, so a
 * collaborator can't change the site by pushing to the `gh-pages` branch or by deploying from their
 * own branch.
 */
async function deployGithubPagesFromActions({
    forge,
    repo,
    logChange,
}: Readonly<{forge: GithubForge; repo: GithubRepo; logChange: (change: string) => void}>) {
    const pagesPaths = [
        ...createRepoPaths(repo),
        'pages',
    ];
    const environmentPaths = [
        ...createRepoPaths(repo),
        'environments',
        pagesEnvironmentName,
    ];
    const branchPoliciesPaths = [
        ...environmentPaths,
        'deployment-branch-policies',
    ];

    const {build_type: buildType} = await forge.rest({
        method: HttpMethod.Get,
        paths: pagesPaths,
        responseShape: defineShape({
            build_type: enumShape(GithubPagesBuildType),
        }),
        isRetryable: true,
    });
    if (buildType !== GithubPagesBuildType.Workflow) {
        await forge.rest({
            method: HttpMethod.Put,
            paths: pagesPaths,
            body: {
                build_type: GithubPagesBuildType.Workflow,
            },
            responseShape: unknownShape(),
        });
        logChange('set Pages to deploy from GitHub Actions');
    }

    const branchPolicy = (
        await forge.rest({
            method: HttpMethod.Get,
            paths: [
                ...createRepoPaths(repo),
                'environments',
            ],
            responseShape: defineShape({
                environments: [
                    {
                        name: '',
                        deployment_branch_policy: nullableShape({
                            protected_branches: false,
                            custom_branch_policies: false,
                        }),
                    },
                ],
            }),
            isRetryable: true,
        })
    ).environments.find(
        (environment) => environment.name === pagesEnvironmentName,
    )?.deployment_branch_policy;
    if (!branchPolicy?.custom_branch_policies || branchPolicy.protected_branches) {
        await forge.rest({
            method: HttpMethod.Put,
            paths: environmentPaths,
            body: {
                deployment_branch_policy: {
                    protected_branches: false,
                    custom_branch_policies: true,
                },
            },
            responseShape: unknownShape(),
        });
        logChange(`limited the '${pagesEnvironmentName}' environment to chosen branches`);
    }

    const {branch_policies: branchPolicies} = await forge.rest({
        method: HttpMethod.Get,
        paths: branchPoliciesPaths,
        search: {
            per_page: githubPageSize,
        },
        responseShape: defineShape({
            branch_policies: [
                {
                    id: 0,
                    name: '',
                    type: enumShape(GithubDeploymentBranchPolicyType),
                },
            ],
        }),
        isRetryable: true,
    });
    function isDefaultBranchPolicy(
        policy: Readonly<{name: string; type: GithubDeploymentBranchPolicyType}>,
    ) {
        return (
            policy.name === repo.defaultBranch &&
            policy.type === GithubDeploymentBranchPolicyType.Branch
        );
    }

    await awaitedForEach(
        branchPolicies.filter((policy) => !isDefaultBranchPolicy(policy)),
        async (policy) => {
            await forge.rest({
                method: HttpMethod.Delete,
                paths: [
                    ...branchPoliciesPaths,
                    policy.id,
                ],
                responseShape: unknownShape(),
            });
            logChange(`removed '${policy.name}' from the '${pagesEnvironmentName}' environment`);
        },
    );
    if (!branchPolicies.some(isDefaultBranchPolicy)) {
        await forge.rest({
            method: HttpMethod.Post,
            paths: branchPoliciesPaths,
            body: {
                name: repo.defaultBranch,
                type: GithubDeploymentBranchPolicyType.Branch,
            },
            responseShape: unknownShape(),
        });
        logChange(`allowed '${repo.defaultBranch}' in the '${pagesEnvironmentName}' environment`);
    }
}

/** Protects every non-archived GitHub repo the `gh` CLI's user owns. */
export const githubProtection: ForgeProtection<GithubForge, GithubRepo> = {
    createForge() {
        return new GithubForge({
            auth: {
                type: AuthType.Cli,
            },
        });
    },
    async listRepos(forge) {
        return (
            (await listOwnedGithubRepos(forge))
                /** Archived repos are read-only, so every write to them fails. */
                .filter((repo) => !repo.archived)
                .map((repo) => {
                    return {
                        owner: repo.owner.login,
                        name: repo.name,
                        pullRequestCreationPolicy: repo.pull_request_creation_policy,
                        hasPages: repo.has_pages,
                        defaultBranch: repo.default_branch,
                        isPrivate: repo.private,
                    };
                })
        );
    },
    adjustments: [
        {
            name: 'collaborators-only pull requests',
            async apply({forge, repo, logChange}) {
                if (
                    repo.pullRequestCreationPolicy ===
                    GithubPullRequestCreationPolicy.CollaboratorsOnly
                ) {
                    return;
                }
                await forge.rest({
                    method: HttpMethod.Patch,
                    paths: createRepoPaths(repo),
                    body: {
                        pull_request_creation_policy:
                            GithubPullRequestCreationPolicy.CollaboratorsOnly,
                    },
                    responseShape: unknownShape(),
                });
                logChange(
                    `set pull request creation to '${GithubPullRequestCreationPolicy.CollaboratorsOnly}'`,
                );
            },
        },
        {
            name: 'GitHub Actions Pages deploys',
            async apply({forge, repo, logChange}) {
                if (repo.hasPages) {
                    await deployGithubPagesFromActions({
                        forge,
                        repo,
                        logChange,
                    });
                }
            },
        },
        {
            name: 'immutable releases',
            async apply({forge, repo, logChange}) {
                const immutableReleasesPaths = [
                    ...createRepoPaths(repo),
                    'immutable-releases',
                ];
                const {enabled} = await forge.rest({
                    method: HttpMethod.Get,
                    paths: immutableReleasesPaths,
                    responseShape: defineShape({
                        enabled: false,
                    }),
                    isRetryable: true,
                });
                if (enabled) {
                    return;
                }
                await forge.rest({
                    method: HttpMethod.Put,
                    paths: immutableReleasesPaths,
                    responseShape: unknownShape(),
                });
                logChange('enabled immutable releases');
            },
        },
        {
            name: 'update rulesets',
            async apply({forge, repo, logChange}) {
                /** GitHub Free rejects every ruleset request on a private repo with a 403. */
                if (repo.isPrivate) {
                    return;
                }
                const rulesetsPaths = [
                    ...createRepoPaths(repo),
                    'rulesets',
                ];
                const existingRulesets = await forge.rest({
                    method: HttpMethod.Get,
                    paths: rulesetsPaths,
                    search: {
                        per_page: githubPageSize,
                    },
                    responseShape: defineShape([
                        {
                            id: 0,
                            name: '',
                        },
                    ]),
                    isRetryable: true,
                });
                const packageJson = await undefinedIfNotFound(
                    forge.rest({
                        method: HttpMethod.Get,
                        paths: [
                            ...createRepoPaths(repo),
                            'contents',
                            'package.json',
                        ],
                        responseShape: unknownShape(),
                        isRetryable: true,
                    }),
                );

                await awaitedForEach(
                    createGithubRulesets(packageJson != undefined),
                    async (ruleset) => {
                        await applyGithubRuleset({
                            forge,
                            rulesetsPaths,
                            ruleset,
                            existingRulesetId: existingRulesets.find(
                                (existing) => existing.name === ruleset.name,
                            )?.id,
                            logChange,
                        });
                    },
                );
                await awaitedForEach(
                    existingRulesets.filter((existing) => {
                        return obsoleteGithubRulesetNames.includes(existing.name);
                    }),
                    async (obsoleteRuleset) => {
                        await forge.rest({
                            method: HttpMethod.Delete,
                            paths: [
                                ...rulesetsPaths,
                                obsoleteRuleset.id,
                            ],
                            responseShape: unknownShape(),
                        });
                        logChange(`removed ruleset '${obsoleteRuleset.name}'`);
                    },
                );
            },
        },
    ],
};
