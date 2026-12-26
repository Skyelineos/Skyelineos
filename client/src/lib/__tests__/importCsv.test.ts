/**
 * Wave29: RFC4180-ish CSV parser for the Import Center. The old
 * line-splitting parser handled quoted commas but broke on quoted
 * newlines (scope text) and `""` escapes.
 */
import { parseCSV, col } from '../importCsv';

describe('parseCSV', () => {
  test('plain rows, headers, trimming', () => {
    const { headers, rows } = parseCSV('name, trade \nCarlos Vega, Electrical\nPam Nguyen,Tile\n');
    expect(headers).toEqual(['name', 'trade']);
    expect(rows).toEqual([
      { name: 'Carlos Vega', trade: 'Electrical' },
      { name: 'Pam Nguyen', trade: 'Tile' },
    ]);
  });

  test('quoted field with embedded comma', () => {
    const { rows } = parseCSV('name,address\n"Miller, John","445 Bluebell Dr, Austin TX"');
    expect(rows).toEqual([{ name: 'Miller, John', address: '445 Bluebell Dr, Austin TX' }]);
  });

  test('quoted field with embedded newline stays one row', () => {
    const csv = 'name,content\nFraming Scope,"Frame all walls.\nInclude headers, blocking,\nand shear nailing."\nRoofing,Shingle roof';
    const { rows } = parseCSV(csv);
    expect(rows).toHaveLength(2);
    expect(rows[0].content).toBe('Frame all walls.\nInclude headers, blocking,\nand shear nailing.');
    expect(rows[1]).toEqual({ name: 'Roofing', content: 'Shingle roof' });
  });

  test('escaped double quotes inside quoted field', () => {
    const { rows } = parseCSV('name,notes\nOak 5in,"White Oak 5"" wide plank, prefinished"');
    expect(rows[0].notes).toBe('White Oak 5" wide plank, prefinished');
  });

  test('CRLF endings and CRLF inside quotes', () => {
    const { rows } = parseCSV('name,content\r\nScope,"line one\r\nline two"\r\nNext,plain\r\n');
    expect(rows).toHaveLength(2);
    expect(rows[0].content).toBe('line one\r\nline two');
    expect(rows[1].name).toBe('Next');
  });

  test('bare CR endings', () => {
    const { rows } = parseCSV('a,b\r1,2\r3,4');
    expect(rows).toEqual([{ a: '1', b: '2' }, { a: '3', b: '4' }]);
  });

  test('UTF-8 BOM stripped from first header', () => {
    const { headers, rows } = parseCSV('\uFEFFname,trade\nCarlos,Electrical');
    expect(headers).toEqual(['name', 'trade']);
    expect(rows[0].name).toBe('Carlos');
  });

  test('quoted contents preserved, unquoted trimmed', () => {
    const { rows } = parseCSV('a,b\n"  padded  ",  loose  ');
    expect(rows[0]).toEqual({ a: '  padded  ', b: 'loose' });
  });

  test('blank lines skipped, missing trailing cells are empty', () => {
    const { rows } = parseCSV('a,b,c\n\n1,2\n\n3,4,5\n');
    expect(rows).toEqual([
      { a: '1', b: '2', c: '' },
      { a: '3', b: '4', c: '5' },
    ]);
  });

  test('empty and header-only input', () => {
    expect(parseCSV('')).toEqual({ headers: [], rows: [] });
    expect(parseCSV('name,trade')).toEqual({ headers: ['name', 'trade'], rows: [] });
    expect(parseCSV('\n\n')).toEqual({ headers: [], rows: [] });
  });

  test('unterminated quote is lenient, keeps the rest of the field', () => {
    const { rows } = parseCSV('name,content\nScope,"never closed, still here');
    expect(rows).toEqual([{ name: 'Scope', content: 'never closed, still here' }]);
  });

  test('quote mid-unquoted-field is literal text', () => {
    const { rows } = parseCSV('name\nWhite Oak 5" plank');
    expect(rows[0].name).toBe('White Oak 5" plank');
  });
});

describe('col', () => {
  const row = { 'Project Name': ' Miller Ranch ', 'qty': '', 'Unit-Cost': '12.50' };

  test('matches aliases ignoring case/spaces/dashes/underscores', () => {
    expect(col(row, 'projectname', 'project')).toBe('Miller Ranch');
    expect(col(row, 'unitcost')).toBe('12.50');
  });

  test('blank value falls through to the next alias', () => {
    expect(col({ qty: '  ', quantity: '7' }, 'qty', 'quantity')).toBe('7');
  });

  test('no match returns empty string', () => {
    expect(col(row, 'supplier', 'vendor')).toBe('');
  });
});
