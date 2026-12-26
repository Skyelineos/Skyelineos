import { validateImport, orgStampForImport, resolveProjectIdByName } from '../importValidation';

const columns = [
  { name: 'projectName', aliases: ['projectname', 'project', 'job'], required: true },
  { name: 'description', aliases: ['description', 'item'], required: true },
  { name: 'notes', aliases: ['notes'], required: false },
];

describe('validateImport', () => {
  test('ok when required headers present via alias and values filled', () => {
    const v = validateImport(columns, ['Project', 'Item', 'Notes'], [
      { Project: 'Miller', Item: 'Excavation', Notes: '' },
    ]);
    expect(v.ok).toBe(true);
    expect(v.missingColumns).toEqual([]);
    expect(v.rowsMissingRequired).toEqual([]);
  });

  test('missing required header blocks, named by canonical name', () => {
    const v = validateImport(columns, ['Project', 'Notes'], [{ Project: 'Miller', Notes: 'x' }]);
    expect(v.ok).toBe(false);
    expect(v.missingColumns).toEqual(['description']);
  });

  test('blank required values listed by 1-based row', () => {
    const v = validateImport(columns, ['projectName', 'description'], [
      { projectName: 'Miller', description: 'Dig' },
      { projectName: '  ', description: '' },
      { projectName: 'Chen', description: 'Frame' },
    ]);
    expect(v.ok).toBe(false);
    expect(v.rowsMissingRequired).toEqual([{ row: 2, columns: ['projectName', 'description'] }]);
  });

  test('optional columns never block', () => {
    const v = validateImport(columns, ['job', 'description'], [{ job: 'Miller', description: 'Dig' }]);
    expect(v.ok).toBe(true);
  });
});

describe('orgStampForImport', () => {
  test('stamps active non-legacy org', () => {
    expect(orgStampForImport('active', 'orgA')).toEqual({ orgId: 'orgA' });
  });
  test('legacy / unknown / deny write no stamp', () => {
    expect(orgStampForImport('active', 'skyeline')).toEqual({});
    expect(orgStampForImport('legacy', 'orgA')).toEqual({});
    expect(orgStampForImport('deny', 'orgA')).toEqual({});
    expect(orgStampForImport('active', null)).toEqual({});
  });
});

describe('resolveProjectIdByName', () => {
  const projects = [
    { id: 'p1', name: 'Miller Ranch Home', clientName: 'John Miller' },
    { id: 'p2', name: 'Chen Farmhouse', clientName: 'Robert Chen' },
    { id: 'p3', name: 'Miller Ranch Home', clientName: 'Other' },
  ];
  test('exact case-insensitive name or client match', () => {
    expect(resolveProjectIdByName(projects, ' chen farmhouse ')).toBe('p2');
    expect(resolveProjectIdByName(projects, 'John Miller')).toBe('p1');
  });
  test('ambiguous or unknown refuses (null), never guesses', () => {
    expect(resolveProjectIdByName(projects, 'Miller Ranch Home')).toBeNull();
    expect(resolveProjectIdByName(projects, 'Nope')).toBeNull();
    expect(resolveProjectIdByName(projects, '')).toBeNull();
  });
});
