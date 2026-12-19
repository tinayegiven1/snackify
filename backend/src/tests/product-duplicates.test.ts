import { describe, expect, it } from 'vitest';
import { groupSimilar, similarNames } from '../modules/products/duplicates.service.js';

// Which product names count as the same product when looking for duplicates.
describe('similar product names', () => {
  it('match names that differ only in case, spacing or punctuation', () => {
    expect(similarNames('U-Fresh Maheu', 'U Fresh Maheu')).toBe(true);
    expect(similarNames('Handy Andy', 'handy andy')).toBe(true);
  });

  it('match a name and a longer one that starts with it, and small typos', () => {
    expect(similarNames('Handy Andy', 'Handy Andy (single)')).toBe(true);
    expect(similarNames('Boom Paste', 'Boompaste 150g')).toBe(true);
    expect(similarNames('Groria Munchies', 'Gloria Munchies')).toBe(true);
    expect(similarNames('Lions Matches', 'Lion Matches')).toBe(true);
  });

  it('keep apart names that only share a short start or differ more', () => {
    expect(similarNames('Mega Blu', 'Mega Popped')).toBe(false);
    expect(similarNames('Spuds large', 'Spuds small')).toBe(false);
    expect(similarNames('Sun', 'Sunlight (single)')).toBe(false);
    expect(similarNames('Rosy', 'Rice')).toBe(false);
  });

  it('group names that are alike through each other, leaving single names out', () => {
    const groups = groupSimilar([
      { name: 'Handy Andy' },
      { name: 'Cascade' },
      { name: 'Handy Andy (single)' },
      { name: 'Zimnax' },
      { name: 'Cascade' },
    ]);
    expect(groups.map((group) => group.map((item) => item.name))).toEqual([
      ['Cascade', 'Cascade'],
      ['Handy Andy', 'Handy Andy (single)'],
    ]);
  });
});
