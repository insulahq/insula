/**
 * An async Fastify handler or hook must return the reply it sends.
 *
 * Without the return it resolves with undefined while the answer is still in
 * the onSend hooks. After a handler Fastify then sends a second time ("Cannot
 * write headers", counted as a 500); after a hook it runs the handler that the
 * hook has just refused.
 *
 * Reported: a discarded `reply….send()` (or redirect, callNotFound), and a
 * discarded call of a function in the same file that sends. Not reported:
 * `await`, which waits for the answer, and reply.raw / reply.hijack().
 * Not seen: a discarded call of a sending helper from another file.
 */
const SENDS = new Set(['send', 'redirect', 'callNotFound']);
const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

function findVariable(scope, name) {
  for (let s = scope; s; s = s.upper) {
    const variable = s.set.get(name);
    if (variable) return variable;
  }
  return null;
}

/** True when the value of `node` goes nowhere: a bare statement, `void x`, `a && x`, `a ? x : y`. */
function isDiscarded(node) {
  const { parent } = node;
  switch (parent.type) {
    case 'ExpressionStatement': return true;
    case 'UnaryExpression': return parent.operator === 'void';
    case 'ChainExpression':
    case 'TSNonNullExpression': return isDiscarded(parent);
    case 'LogicalExpression': return parent.right === node && isDiscarded(parent);
    case 'ConditionalExpression': return parent.test !== node && isDiscarded(parent);
    default: return false;
  }
}

export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      send: 'Return the reply (`return reply….{{name}}(…)`): otherwise Fastify answers twice, or runs the handler a hook has refused.',
      helper: '`{{name}}` sends the reply: return its result, or the caller runs on after the answer.',
    },
  },
  create(context) {
    const { sourceCode } = context;
    const senders = new Set();
    const calls = [];

    /** `reply`, by name or by its FastifyReply annotation. */
    function isReply(node) {
      if (node.type !== 'Identifier') return false;
      if (node.name === 'reply') return true;
      const def = findVariable(sourceCode.getScope(node), node.name)?.defs[0];
      const type = def?.name.typeAnnotation?.typeAnnotation;
      return type?.type === 'TSTypeReference' && type.typeName.name === 'FastifyReply';
    }

    /** The reply itself or a chain of calls on it: reply.code(200).type('…'). */
    function isReplyChain(node) {
      let n = node;
      while (n.type === 'CallExpression' && n.callee.type === 'MemberExpression') n = n.callee.object;
      return isReply(n);
    }

    return {
      CallExpression(node) {
        const { callee } = node;
        if (callee.type === 'Identifier') { calls.push(node); return; }
        if (callee.type !== 'MemberExpression' || !SENDS.has(callee.property.name) || !isReplyChain(callee.object)) return;
        if (isDiscarded(node)) context.report({ node, messageId: 'send', data: { name: callee.property.name } });
        let fn = node.parent;
        while (fn && !FUNCTIONS.has(fn.type)) fn = fn.parent;
        if (fn) senders.add(fn);
      },
      'Program:exit'() {
        for (const node of calls) {
          if (!isDiscarded(node)) continue;
          const def = findVariable(sourceCode.getScope(node), node.callee.name)?.defs[0];
          if (senders.has(def?.node) || senders.has(def?.node.init)) {
            context.report({ node, messageId: 'helper', data: { name: node.callee.name } });
          }
        }
      },
    };
  },
};
