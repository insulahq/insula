/**
 * A dialog's title is an <h2>, and the headings below it skip no level.
 *
 * Each page has one <h1>. A dialog titled with an <h3> skips level 2 for
 * anyone who moves through the headings with a screen reader. The size of a
 * heading comes from its classes, never from its level.
 *
 * A dialog is an element with role="dialog"/"alertdialog", aria-modal, or the
 * full-screen backdrop `fixed inset-0`. Not seen: headings inside a component
 * or a variable that the dialog renders, and a dialog without any heading.
 */
const HEADING = /^h([1-6])$/;

/** The fixed text of an attribute: "x", {'x'} or the literal parts of {`x ${y}`}. */
function textOf(value) {
  const node = value?.type === 'JSXExpressionContainer' ? value.expression : value;
  if (node?.type === 'TemplateLiteral') return node.quasis.map((part) => part.value.cooked).join(' ');
  return typeof node?.value === 'string' ? node.value : '';
}

function isDialog(opening) {
  return opening.attributes.some((attribute) => {
    if (attribute.type !== 'JSXAttribute') return false;
    const { name } = attribute.name;
    if (name === 'aria-modal') return true;
    const value = textOf(attribute.value);
    if (name === 'role') return value === 'dialog' || value === 'alertdialog';
    return name === 'className' && /\bfixed inset-0\b/.test(value);
  });
}

export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      title: 'The title of a dialog is an <h2>, not an <h{{level}}>: level 2 would be skipped for screen readers. Set its size with classes.',
      skip: '<h{{level}}> follows <h{{previous}}>: a heading level is skipped in this dialog.',
    },
  },
  create(context) {
    let outermost = null;
    let previous = 0;
    return {
      JSXElement(node) {
        const { openingElement: opening } = node;
        if (!outermost) {
          if (isDialog(opening)) {
            outermost = node;
            previous = 0;
          }
          return;
        }
        const level = Number(HEADING.exec(opening.name.name ?? '')?.[1] ?? 0);
        if (!level) return;
        if (!previous && level !== 2) context.report({ node: opening, messageId: 'title', data: { level } });
        else if (previous && level > previous + 1) context.report({ node: opening, messageId: 'skip', data: { level, previous } });
        previous = level;
      },
      'JSXElement:exit'(node) {
        if (node === outermost) outermost = null;
      },
    };
  },
};
