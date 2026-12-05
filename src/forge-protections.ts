// cspell:words forgejo gitea

import {ForgeType} from 'forge-adapter';
import {type ForgeProtections} from './apply-forge-protections.js';
import {githubProtection} from './forges/github-protection.js';

/** Every forge this repo protects repos on. */
export const forgeProtections: ForgeProtections = {
    [ForgeType.Github]: githubProtection,
    [ForgeType.Gitlab]: undefined,
    [ForgeType.Gitea]: undefined,
    [ForgeType.Forgejo]: undefined,
};
