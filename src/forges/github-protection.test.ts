import {assert, assertWrap, check} from '@augment-vir/assert';
import {createArray, HttpMethod, HttpStatus} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {AuthType, GithubForge} from 'forge-adapter';
import defaultBranchProtectionRuleset from '../github-rulesets/default-branch-protection.json' with {type: 'json'};
import tagProtectionRuleset from '../github-rulesets/tag-protection.json' with {type: 'json'};
import {
    GithubDeploymentBranchPolicyType,
    GithubPagesBuildType,
    githubProtection,
    GithubPullRequestCreationPolicy,
    type GithubRepo,
} from './github-protection.js';

type FakeRequest = {
    method: string;
    /** Relative to GitHub's API origin, including any search params. */
    url: string;
    body: unknown;
};

/**
 * Creates a forge whose requests are answered by `respond` instead of GitHub. `respond` returning
 * `undefined` answers with a 404.
 */
function createFakeForge(respond: (request: Readonly<FakeRequest>) => unknown) {
    const requests: FakeRequest[] = [];

    return {
        requests,
        forge: new GithubForge({
            auth: {
                type: AuthType.Token,
                token: 'fake-token',
            },
            async fetch(input, init) {
                const request = {
                    method: init?.method || HttpMethod.Get,
                    url: assertWrap.isString(input).replace('https://api.github.com', ''),
                    body: check.isString(init?.body) ? JSON.parse(init.body) : undefined,
                };
                requests.push(request);
                const responseBody = respond(request);
                return await Promise.resolve(
                    responseBody == undefined
                        ? Response.json(
                              {
                                  message: 'Not Found',
                              },
                              {
                                  status: HttpStatus.NotFound,
                              },
                          )
                        : Response.json(responseBody),
                );
            },
        }),
    };
}

const exampleRepo: GithubRepo = {
    owner: 'example-owner',
    name: 'example-repo',
    pullRequestCreationPolicy: GithubPullRequestCreationPolicy.All,
    hasPages: true,
    defaultBranch: 'dev',
    isPrivate: false,
};

function findAdjustment(name: string) {
    return assertWrap.isDefined(
        githubProtection.adjustments.find((adjustment) => adjustment.name === name),
    );
}

/** Applies the named adjustment and resolves to every change it logged. */
async function applyAdjustment({
    name,
    forge,
    repo,
}: Readonly<{name: string; forge: GithubForge; repo: GithubRepo}>) {
    const changes: string[] = [];
    await findAdjustment(name).apply({
        forge,
        repo,
        logChange(change) {
            changes.push(change);
        },
    });
    return changes;
}

describe('githubProtection', () => {
    it('creates a GitHub forge', () => {
        assert.instanceOf(githubProtection.createForge(), GithubForge);
    });

    it('lists every page of non-archived repos', async () => {
        const fakeForge = createFakeForge(({url}) => {
            return url.endsWith('&page=1')
                ? createArray(100, (index) => {
                      return {
                          name: `repo-${index}`,
                          owner: {
                              login: 'example-owner',
                          },
                          archived: index !== 0,
                          has_pages: false,
                          default_branch: 'main',
                          private: false,
                      };
                  })
                : [
                      {
                          name: 'last-repo',
                          owner: {
                              login: 'example-owner',
                          },
                          archived: false,
                          has_pages: true,
                          default_branch: 'dev',
                          private: true,
                          pull_request_creation_policy:
                              GithubPullRequestCreationPolicy.CollaboratorsOnly,
                      },
                  ];
        });

        assert.deepEquals(await githubProtection.listRepos(fakeForge.forge), [
            {
                owner: 'example-owner',
                name: 'repo-0',
                pullRequestCreationPolicy: undefined,
                hasPages: false,
                defaultBranch: 'main',
                isPrivate: false,
            },
            {
                owner: 'example-owner',
                name: 'last-repo',
                pullRequestCreationPolicy: GithubPullRequestCreationPolicy.CollaboratorsOnly,
                hasPages: true,
                defaultBranch: 'dev',
                isPrivate: true,
            },
        ]);
    });

    describe('collaborators-only pull requests', () => {
        it('restricts pull request creation', async () => {
            const fakeForge = createFakeForge(() => {
                return {};
            });

            assert.deepEquals(
                {
                    change: await applyAdjustment({
                        name: 'collaborators-only pull requests',
                        forge: fakeForge.forge,
                        repo: exampleRepo,
                    }),
                    requests: fakeForge.requests,
                },
                {
                    change: [
                        "set pull request creation to 'collaborators_only'",
                    ],
                    requests: [
                        {
                            method: HttpMethod.Patch,
                            url: '/repos/example-owner/example-repo',
                            body: {
                                pull_request_creation_policy:
                                    GithubPullRequestCreationPolicy.CollaboratorsOnly,
                            },
                        },
                    ],
                },
            );
        });

        it('skips a repo that is already restricted', async () => {
            const fakeForge = createFakeForge(() => undefined);

            assert.deepEquals(
                {
                    change: await applyAdjustment({
                        name: 'collaborators-only pull requests',
                        forge: fakeForge.forge,
                        repo: {
                            ...exampleRepo,
                            pullRequestCreationPolicy:
                                GithubPullRequestCreationPolicy.CollaboratorsOnly,
                        },
                    }),
                    requests: fakeForge.requests,
                },
                {
                    change: [],
                    requests: [],
                },
            );
        });
    });

    describe('GitHub Actions Pages deploys', () => {
        const repoPath = '/repos/example-owner/example-repo';
        const branchPoliciesPath = `${repoPath}/environments/github-pages/deployment-branch-policies`;

        async function applyPagesDeploys({
            repo,
            fakeForge,
        }: Readonly<{
            repo: GithubRepo;
            fakeForge: ReturnType<typeof createFakeForge>;
        }>) {
            return {
                change: await applyAdjustment({
                    name: 'GitHub Actions Pages deploys',
                    forge: fakeForge.forge,
                    repo,
                }),
                requests: fakeForge.requests.map((request) => {
                    return `${request.method} ${request.url}`;
                }),
            };
        }

        it('skips a repo without Pages', async () => {
            assert.deepEquals(
                await applyPagesDeploys({
                    repo: {
                        ...exampleRepo,
                        hasPages: false,
                    },
                    fakeForge: createFakeForge(() => undefined),
                }),
                {
                    change: [],
                    requests: [],
                },
            );
        });

        it('moves a branch deploy to GitHub Actions on the default branch', async () => {
            const fakeForge = createFakeForge(({method, url}) => {
                if (method !== HttpMethod.Get) {
                    return {};
                } else if (url === `${repoPath}/pages`) {
                    return {
                        build_type: GithubPagesBuildType.Legacy,
                    };
                } else if (url === `${repoPath}/environments`) {
                    return {
                        environments: [],
                    };
                } else {
                    return {
                        branch_policies: [
                            {
                                id: 3,
                                name: 'gh-pages',
                                type: GithubDeploymentBranchPolicyType.Branch,
                            },
                        ],
                    };
                }
            });

            assert.deepEquals(
                {
                    ...(await applyPagesDeploys({
                        repo: exampleRepo,
                        fakeForge,
                    })),
                    writtenBodies: fakeForge.requests
                        .filter((request) => request.method !== HttpMethod.Get)
                        .map((request) => request.body),
                },
                {
                    change: [
                        'set Pages to deploy from GitHub Actions',
                        "limited the 'github-pages' environment to chosen branches",
                        "removed 'gh-pages' from the 'github-pages' environment",
                        "allowed 'dev' in the 'github-pages' environment",
                    ],
                    requests: [
                        `GET ${repoPath}/pages`,
                        `PUT ${repoPath}/pages`,
                        `GET ${repoPath}/environments`,
                        `PUT ${repoPath}/environments/github-pages`,
                        `GET ${branchPoliciesPath}?per_page=100`,
                        `DELETE ${branchPoliciesPath}/3`,
                        `POST ${branchPoliciesPath}`,
                    ],
                    writtenBodies: [
                        {
                            build_type: GithubPagesBuildType.Workflow,
                        },
                        {
                            deployment_branch_policy: {
                                protected_branches: false,
                                custom_branch_policies: true,
                            },
                        },
                        undefined,
                        {
                            name: 'dev',
                            type: GithubDeploymentBranchPolicyType.Branch,
                        },
                    ],
                },
            );
        });

        it('skips a repo that already deploys from GitHub Actions', async () => {
            assert.deepEquals(
                await applyPagesDeploys({
                    repo: exampleRepo,
                    fakeForge: createFakeForge(({url}) => {
                        if (url === `${repoPath}/pages`) {
                            return {
                                build_type: GithubPagesBuildType.Workflow,
                            };
                        } else if (url === `${repoPath}/environments`) {
                            return {
                                environments: [
                                    {
                                        name: 'github-pages',
                                        deployment_branch_policy: {
                                            protected_branches: false,
                                            custom_branch_policies: true,
                                        },
                                    },
                                ],
                            };
                        } else {
                            return {
                                branch_policies: [
                                    {
                                        id: 4,
                                        name: 'dev',
                                        type: GithubDeploymentBranchPolicyType.Branch,
                                    },
                                ],
                            };
                        }
                    }),
                }),
                {
                    change: [],
                    requests: [
                        `GET ${repoPath}/pages`,
                        `GET ${repoPath}/environments`,
                        `GET ${branchPoliciesPath}?per_page=100`,
                    ],
                },
            );
        });
        it('replaces a tag policy and an environment limited to protected branches', async () => {
            assert.deepEquals(
                await applyPagesDeploys({
                    repo: exampleRepo,
                    fakeForge: createFakeForge(({method, url}) => {
                        if (method !== HttpMethod.Get) {
                            return {};
                        } else if (url === `${repoPath}/pages`) {
                            return {
                                build_type: GithubPagesBuildType.Workflow,
                            };
                        } else if (url === `${repoPath}/environments`) {
                            return {
                                environments: [
                                    {
                                        name: 'github-pages',
                                        deployment_branch_policy: {
                                            protected_branches: true,
                                            custom_branch_policies: false,
                                        },
                                    },
                                ],
                            };
                        } else {
                            return {
                                branch_policies: [
                                    {
                                        id: 5,
                                        name: 'dev',
                                        type: GithubDeploymentBranchPolicyType.Tag,
                                    },
                                ],
                            };
                        }
                    }),
                }),
                {
                    change: [
                        "limited the 'github-pages' environment to chosen branches",
                        "removed 'dev' from the 'github-pages' environment",
                        "allowed 'dev' in the 'github-pages' environment",
                    ],
                    requests: [
                        `GET ${repoPath}/pages`,
                        `GET ${repoPath}/environments`,
                        `PUT ${repoPath}/environments/github-pages`,
                        `GET ${branchPoliciesPath}?per_page=100`,
                        `DELETE ${branchPoliciesPath}/5`,
                        `POST ${branchPoliciesPath}`,
                    ],
                },
            );
        });

        it('logs changes made before a later request fails', async () => {
            const changes: string[] = [];

            await assert.throws(
                findAdjustment('GitHub Actions Pages deploys').apply({
                    forge: createFakeForge(({method, url}) => {
                        if (method !== HttpMethod.Get) {
                            return {};
                        } else if (url === `${repoPath}/pages`) {
                            return {
                                build_type: GithubPagesBuildType.Legacy,
                            };
                        } else {
                            return undefined;
                        }
                    }).forge,
                    repo: exampleRepo,
                    logChange(change) {
                        changes.push(change);
                    },
                }),
            );

            assert.deepEquals(changes, [
                'set Pages to deploy from GitHub Actions',
            ]);
        });
    });

    describe('immutable releases', () => {
        it('enables immutable releases', async () => {
            const fakeForge = createFakeForge(({method}) => {
                return method === HttpMethod.Get
                    ? {
                          enabled: false,
                      }
                    : {};
            });

            assert.deepEquals(
                {
                    change: await applyAdjustment({
                        name: 'immutable releases',
                        forge: fakeForge.forge,
                        repo: exampleRepo,
                    }),
                    methods: fakeForge.requests.map((request) => request.method),
                },
                {
                    change: [
                        'enabled immutable releases',
                    ],
                    methods: [
                        HttpMethod.Get,
                        HttpMethod.Put,
                    ],
                },
            );
        });

        it('skips a repo that already has them', async () => {
            const fakeForge = createFakeForge(() => {
                return {
                    enabled: true,
                };
            });

            assert.deepEquals(
                {
                    change: await applyAdjustment({
                        name: 'immutable releases',
                        forge: fakeForge.forge,
                        repo: exampleRepo,
                    }),
                    methods: fakeForge.requests.map((request) => request.method),
                },
                {
                    change: [],
                    methods: [
                        HttpMethod.Get,
                    ],
                },
            );
        });
    });

    describe('update rulesets', () => {
        const rulesetsPath = '/repos/example-owner/example-repo/rulesets';

        /**
         * Answers the ruleset list with `existingRulesets`, each ruleset's GET by its `id`, and the
         * `package.json` GET with a 404 unless `hasPackageJson`.
         */
        async function updateRulesets(
            existingRulesets: ReadonlyArray<{id: number; name: string} & Record<string, unknown>>,
            hasPackageJson = true,
        ) {
            const fakeForge = createFakeForge(({method, url}) => {
                if (method !== HttpMethod.Get) {
                    return {};
                } else if (url === `${rulesetsPath}?per_page=100`) {
                    return existingRulesets;
                } else if (url === '/repos/example-owner/example-repo/contents/package.json') {
                    return hasPackageJson ? {} : undefined;
                } else {
                    return existingRulesets.find(
                        (existing) => url === `${rulesetsPath}/${existing.id}`,
                    );
                }
            });

            return {
                change: await applyAdjustment({
                    name: 'update rulesets',
                    forge: fakeForge.forge,
                    repo: exampleRepo,
                }),
                writes: fakeForge.requests
                    .filter((request) => request.method !== HttpMethod.Get)
                    .map((request) => {
                        return {
                            request: `${request.method} ${request.url}`,
                            body: request.body,
                        };
                    }),
            };
        }

        it('creates missing rulesets', async () => {
            assert.deepEquals(await updateRulesets([]), {
                change: [
                    "created ruleset 'default-branch-protection'",
                    "created ruleset 'tag protection'",
                ],
                writes: [
                    {
                        request: `POST ${rulesetsPath}`,
                        body: defaultBranchProtectionRuleset,
                    },
                    {
                        request: `POST ${rulesetsPath}`,
                        body: tagProtectionRuleset,
                    },
                ],
            });
        });

        it('skips a private repo', async () => {
            const fakeForge = createFakeForge(() => {
                return {};
            });

            assert.deepEquals(
                {
                    change: await applyAdjustment({
                        name: 'update rulesets',
                        forge: fakeForge.forge,
                        repo: {
                            ...exampleRepo,
                            isPrivate: true,
                        },
                    }),
                    requests: fakeForge.requests,
                },
                {
                    change: [],
                    requests: [],
                },
            );
        });

        it('requires no status checks on a repo without a package.json', async () => {
            const {writes} = await updateRulesets([], false);

            assert.deepEquals(writes[0]?.body, {
                ...defaultBranchProtectionRuleset,
                rules: defaultBranchProtectionRuleset.rules.slice(0, -1),
            });
        });

        it('updates differing rulesets and removes obsolete ones', async () => {
            assert.deepEquals(
                await updateRulesets([
                    {
                        ...defaultBranchProtectionRuleset,
                        id: 7,
                        enforcement: 'disabled',
                    },
                    {
                        ...tagProtectionRuleset,
                        id: 8,
                    },
                    {
                        id: 9,
                        name: 'gh-pages',
                    },
                    {
                        id: 10,
                        name: 'dev protection',
                    },
                ]),
                {
                    change: [
                        "updated ruleset 'default-branch-protection'",
                        "removed ruleset 'gh-pages'",
                        "removed ruleset 'dev protection'",
                    ],
                    writes: [
                        {
                            request: `PUT ${rulesetsPath}/7`,
                            body: defaultBranchProtectionRuleset,
                        },
                        {
                            request: `DELETE ${rulesetsPath}/9`,
                            body: undefined,
                        },
                        {
                            request: `DELETE ${rulesetsPath}/10`,
                            body: undefined,
                        },
                    ],
                },
            );
        });

        it('skips matching rulesets, ignoring fields they do not set', async () => {
            assert.deepEquals(
                await updateRulesets([
                    {
                        ...defaultBranchProtectionRuleset,
                        id: 7,
                        created_at: '2026-01-01T00:00:00Z',
                    },
                    {
                        ...tagProtectionRuleset,
                        id: 8,
                    },
                ]),
                {
                    change: [],
                    writes: [],
                },
            );
        });
    });
});
