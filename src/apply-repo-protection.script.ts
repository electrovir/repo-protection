/**
 * Applies one forge's protection settings to every repo the current user owns there. Run with `npm
 * start -- <forge> [--limit <count>]`, such as `npm start -- github --limit 3`.
 */

import {log} from '@augment-vir/common';
import {confirm} from '@inquirer/prompts';
import {ArgValueType, FlagRequirement, parseArgs} from 'cli-vir';
import {ForgeType} from 'forge-adapter';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {applyForgeProtections} from './apply-forge-protections.js';
import {forgeProtections} from './forge-protections.js';

try {
    const args = parseArgs(
        process.argv,
        {
            forge: {
                position: 0,
                required: true,
                type: ForgeType,
                description: 'Which forge to protect repos on.',
            },
            limit: {
                flag: {
                    valueRequirement: FlagRequirement.Required,
                },
                type: ArgValueType.Number,
                description:
                    'Only protect this many repos, to try a run before applying it everywhere.',
            },
        },
        {
            binName: undefined,
            packageJsonPath: undefined,
            importMeta: import.meta,
        },
    );

    await applyForgeProtections({
        forgeType: args.forge,
        repoLimit: args.limit || undefined,
        stateFilePath: join(tmpdir(), 'repo-protection', `${args.forge}.json`),
        protections: forgeProtections,
        log,
        waitBetweenAdjustments: {
            seconds: 1,
        },
        async confirm(message) {
            return await confirm({
                message,
            });
        },
    });
    log.success('Done.');
    process.exit(0);
} catch (error) {
    log.error(error);
    process.exit(1);
}
