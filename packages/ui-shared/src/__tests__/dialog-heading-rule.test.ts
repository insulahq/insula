// @vitest-environment node
import { RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import rule from '../../eslint-rules/dialog-heading.js';

const title = (level: number) => [{ messageId: 'title', data: { level } }];

new RuleTester({
  languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
}).run('dialog-heading', rule, {
  valid: [
    '<div role="dialog"><h2>Title</h2><h3>One</h3><h4>Detail</h4><h3>Two</h3></div>',
    '<div className="fixed inset-0 z-50"><div><h2 className="text-sm">Title</h2></div></div>',
    '<div role="dialog" aria-label="Terminal"><p>no heading</p></div>',
    '<section><h3>Not a dialog</h3></section>',
    '<><div role="dialog"><h2>A</h2><h3>a</h3></div><div role="dialog"><h2>B</h2></div></>',
    // A confirmation inside a dialog continues the outer dialog's levels.
    '<div role="dialog"><h2>A</h2><div className="fixed inset-0"><h3>Sure?</h3></div></div>',
  ],
  invalid: [
    { code: '<div role="dialog"><h3>Title</h3></div>', errors: title(3) },
    { code: '<div role="alertdialog"><h4>Title</h4></div>', errors: title(4) },
    { code: '<div aria-modal="true"><h1>Title</h1></div>', errors: title(1) },
    { code: 'const x = open && <div className="fixed inset-0 bg-black/50"><h3>Title</h3></div>;', errors: title(3) },
    { code: '<div className={`fixed inset-0 ${z}`}><h3>Title</h3></div>', errors: title(3) },
    { code: '<div role="dialog"><h2>Title</h2><h4>One</h4></div>', errors: [{ messageId: 'skip', data: { level: 4, previous: 2 } }] },
    { code: '<><div role="dialog"><h2>A</h2></div><div role="dialog"><h3>B</h3></div></>', errors: title(3) },
  ],
});
