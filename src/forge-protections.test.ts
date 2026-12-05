import {assert, check} from '@augment-vir/assert';
import {getObjectTypedValues, removeDuplicates} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {forgeProtections} from './forge-protections.js';

describe('forgeProtections', () => {
    it('names each adjustment uniquely within its forge', () => {
        getObjectTypedValues(forgeProtections)
            .filter(check.isTruthy)
            .forEach((protection) => {
                const names = protection.adjustments.map((adjustment) => adjustment.name);
                assert.deepEquals(names, removeDuplicates(names));
            });
    });
});
