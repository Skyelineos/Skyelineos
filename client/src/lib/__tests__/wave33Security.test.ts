import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'fs';
import { join } from 'path';
import { sanitizeTemplateHtml } from '../templates/sanitizeHtml';

const SRC = join(__dirname, '..', '..');

describe('wave33 sanitizeTemplateHtml', () => {
  it('drops script/iframe/svg with contents, strips handlers', () => {
    const out = sanitizeTemplateHtml(
      '<p onclick="alert(1)">Hi<script>alert(2)</script>' +
      '<iframe src="https://evil.example"></iframe>' +
      '<svg><a xlink:href="javascript:alert(3)"><text>x</text></a></svg></p>',
    );
    expect(out).toContain('Hi');
    expect(out).not.toMatch(/script|iframe|svg|onclick|alert/);
  });

  it('strips javascript:/data:text/html URLs, keeps https + rel', () => {
    const out = sanitizeTemplateHtml(
      '<a href="javascript:alert(1)">a</a>' +
      '<a href="https://example.com/x">b</a>' +
      '<img src="data:text/html;base64,PHNjcmlwdD4=" alt="x">' +
      '<img src="data:image/png;base64,iVBORw0KGgo=" alt="y">',
    );
    expect(out).not.toContain('javascript:');
    expect(out).not.toContain('data:text/html');
    expect(out).toContain('https://example.com/x');
    expect(out).toContain('rel="noopener noreferrer"');
    expect(out).toContain('data:image/png');
  });

  it('unwraps unknown tags, filters style to safe props', () => {
    const out = sanitizeTemplateHtml(
      '<section><p style="color:red;background:url(javascript:alert(1));position:fixed">T</p></section>',
    );
    expect(out).not.toContain('section');
    expect(out).toContain('color:red');
    expect(out).not.toMatch(/url\(|position/);
  });

  it('Wave35: control-char / backslash scheme smuggling stripped', () => {
    const out = sanitizeTemplateHtml(
      '<a href="jav&#x09;ascript:alert(1)">a</a>' +
      '<a href="jav&#x0a;ascript:alert(1)">b</a>' +
      '<a href="&#x01;javascript:alert(1)">c</a>' +
      '<a href="/\\evil.example">d</a>' +
      '<a href="\\\\evil.example">e</a>' +
      '<a href="https://example.com/ok">f</a>',
    );
    expect(out).not.toMatch(/javascript:|evil\.example/);
    expect(out).toContain('https://example.com/ok');
  });

  it('keeps editor markup: headings, lists, tables', () => {
    const out = sanitizeTemplateHtml(
      '<h2>Scope</h2><ul><li>One</li></ul>' +
      '<table style="width:100%;border-collapse:collapse"><tr><td style="border:1px solid #ccc;padding:4px">A</td></tr></table>',
    );
    expect(out).toContain('<h2>Scope</h2>');
    expect(out).toContain('<li>One</li>');
    expect(out).toContain('border-collapse:collapse');
    expect(out).toContain('>A</td>');
  });
});

describe('wave33 testMode DEV gate (source guard)', () => {
  it('only lib/testMode.ts reads the localStorage flag', () => {
    for (const rel of ['auth/AuthContext.tsx', 'auth/ProtectedRoute.tsx']) {
      const src = readFileSync(join(SRC, rel), 'utf8');
      expect(src).not.toContain("localStorage.getItem('testMode')");
      expect(src).toContain('isDevTestMode()');
    }
    const gate = readFileSync(join(SRC, 'lib/testMode.ts'), 'utf8');
    expect(gate).toContain('localhost');
    expect(gate.split('\n').filter(l => !l.trim().startsWith('//')).join('\n')).not.toContain('import.meta');
  });

  it('ProtectedRoute role check does not skip a null user', () => {
    const src = readFileSync(join(SRC, 'auth/ProtectedRoute.tsx'), 'utf8');
    expect(src).not.toContain('allowedRoles.length > 0 && user');
  });

  it('Wave36: legitimate spaces percent-encoded, authority backslash rejected', () => {
    const out = sanitizeTemplateHtml('<a href="https://example.com/my file.pdf">x</a><a href="/\\evil.example">y</a>');
    expect(out).toContain('https://example.com/my%20file.pdf');
    expect(out).not.toContain('evil.example');
  });
  it('template editor sanitizes seed/save/print and has no fake client', () => {
    const src = readFileSync(
      join(SRC, 'components/templates/DocumentTemplateEditor.tsx'), 'utf8');
    expect(src.match(/sanitizeTemplateHtml\(/g)?.length).toBeGreaterThanOrEqual(3);
    expect(src).not.toContain('John Smith');
  });
});

import { rowsToCsv } from '../exportCsv';

describe('wave33 exportCsv', () => {
  it('quotes, escapes, and neutralizes formula cells', () => {
    const csv = rowsToCsv([
      { name: 'A, "B"', amount: 12.5, note: '=SUM(A1:A9)' },
      { name: 'C', amount: null, extra: 'x\ny' },
    ]);
    expect(csv).toContain('name,amount,note,extra');
    expect(csv).toContain('"A, ""B"""');
    expect(csv).toContain("'=SUM(A1:A9)");
    expect(csv).toContain('"x\ny"');
  });
  it('Wave35: leading-space formulas guarded, headers quoted, negatives numeric', () => {
    const csv = rowsToCsv([{ '=HYPERLINK(x)': ' =SUM(A1)', amount: -12.5, note: ' @SUM(A1)' }]);
    expect(csv).toContain("'=HYPERLINK(x)");
    expect(csv).toContain("' =SUM(A1)");
    expect(csv).toContain("' @SUM(A1)");
    expect(csv).toContain('-12.5');
    expect(csv).not.toContain("'-12.5");
  });
  it('Wave36: semicolon/tab delimiter injection quoted; numeric strings stay numeric', () => {
    const csv = rowsToCsv([{ note: 'a;=SUM(1+1)', x: 'a\t=SUM(1+1)', amt: '-12.5e3', pct: '-.5' }]);
    expect(csv).toContain('"a;=SUM(1+1)"');
    expect(csv).toContain('"a\t=SUM(1+1)"');
    expect(csv).toContain('-12.5e3');
    expect(csv).not.toContain("'-12.5e3");
    expect(rowsToCsv([{ 'a,"b': 1 }])).toContain('"a,""b"');
  });
  it('empty rows -> empty string (no fake file)', () => {
    expect(rowsToCsv([])).toBe('');
  });
});

describe('wave33 fake-success / swallow guards (source)', () => {
  const fnSrc = readFileSync(join(SRC, '..', '..', 'functions/src/index.ts'), 'utf8');
  it('archive persists, schedule generate is honest 501', () => {
    expect(fnSrc).toContain("status: 'archived'");
    expect(fnSrc).toContain('Schedule generation is not implemented');
    expect(fnSrc).not.toContain('Schedule generated successfully');
  });
  it('no catch swallows errors as empty list', () => {
    expect(fnSrc).not.toMatch(/catch[^\n]*res\.json\(\[\]\)/);
    expect(fnSrc).not.toContain('res.json([]); // Graceful fallback');
  });
  it('project-managers / notifications are not stubs', () => {
    expect(fnSrc).not.toContain("app.get('/api/project-managers', requireStaff, (req: any, res: any) => { res.json([]); })");
    expect(fnSrc).toContain("db.collection('notifications')");
  });
});

describe('wave33 critical route guards (source)', () => {
  const read = (rel: string) => readFileSync(join(SRC, '..', '..', rel), 'utf8');
  it('QBO OAuth start is admin POST, GET is 410, state expires', () => {
    const src = read('functions/src/index.ts');
    expect(src).toContain("app.post('/api/qbo/oauth/start', requireAdmin");
    expect(src).toContain("app.get('/qbo/oauth/start'");
    expect(src).toContain('expiresAtMs');
    expect(src).not.toContain("const state = Math.random()");
  });
  it('extract-estimate is GC-only + path policy', () => {
    const src = read('functions/src/estimates/extractEstimateRoute.ts');
    expect(src).toContain('requireGcOnly');
    expect(src).toContain("requireAuthorizedStoragePath('estimateImport')");
  });
  it('Twilio voice/SMS hard-reject invalid signatures', () => {
    expect(read('functions/src/voice/voiceRoutes.ts')).not.toContain('allowing through');
    expect(read('functions/src/notifications/smsInboundRoute.ts')).toContain('verifyTwilioSignature');
  });
  it('estimate client-response has no staff bypass', () => {
    const src = read('functions/src/estimates/estimateRoutes.ts');
    expect(src).toContain('NO staff bypass');
    expect(src).toContain('staffProjectAccess');
  });
});
