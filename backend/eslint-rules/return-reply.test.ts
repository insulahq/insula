import { RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import rule from './return-reply.js';

const send = (name = 'send') => [{ messageId: 'send', data: { name } }];

new RuleTester({ languageOptions: { parser: tseslint.parser } }).run('return-reply', rule as never, {
  valid: [
    'app.get("/x", async (request, reply) => { return reply.status(204).send(); });',
    'app.get("/x", async (request, reply) => reply.send(1));',
    'app.get("/x", async (request, reply) => { await reply.send(1); });',
    'app.get("/x", async (request, reply) => { reply.header("a", "b"); return 1; });',
    'app.get("/x", async (request, reply) => { reply.hijack(); reply.raw.end("x"); });',
    'app.get("/x", async (request, reply) => { return ok ? reply.send(1) : reply.send(2); });',
    'async function f(socket: WebSocket) { socket.send("x"); }',
    'function fail(reply) { return reply.send(1); } async (request, reply) => { return fail(reply); }',
    'function fail(reply) { return reply.send(1); } async (request, reply) => { await fail(reply); }',
    'function cookies(reply) { reply.header("a", "b"); } async (request, reply) => { cookies(reply); return 1; }',
  ],
  invalid: [
    { code: 'app.get("/x", async (request, reply) => { reply.status(204).send(); });', errors: send() },
    { code: 'app.get("/x", async (request, reply) => { if (bad) { reply.code(400).send(1); return; } return 2; });', errors: send() },
    { code: 'app.addHook("onRequest", async (request, reply) => { if (bad) reply.code(503).header("a", "b").send(1); });', errors: send() },
    { code: 'async function h(req, res: FastifyReply) { res.send(1); }', errors: send() },
    { code: 'async (request, reply) => { reply.redirect("/y"); }', errors: send('redirect') },
    { code: 'async (request, reply) => { reply.callNotFound(); }', errors: send('callNotFound') },
    { code: 'async (request, reply) => { void reply.send(1); }', errors: send() },
    { code: 'async (request, reply) => { bad && reply.send(1); }', errors: send() },
    { code: 'function fail(reply) { return reply.send(1); } async (request, reply) => { fail(reply); return 2; }', errors: [{ messageId: 'helper', data: { name: 'fail' } }] },
    { code: 'const fail = (reply) => reply.send(1); async (request, reply) => { fail(reply); }', errors: [{ messageId: 'helper', data: { name: 'fail' } }] },
  ],
});
