import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const server = new Server({ name: 'fixture', version: '1' }, { capabilities: { tools: {} } });
let n = 0;
server.setRequestHandler(CallToolRequestSchema, async ({ params: { name, arguments: a } }) => {
  if (name === 'ctx_compose')
    return {
      content: [
        {
          type: 'text',
          text: process.env.LEAN_RESPONSE
            ? readFileSync(process.env.LEAN_RESPONSE, 'utf8')
            : 'No structured source lines',
        },
      ],
    };
  if (name === 'manage') {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            repoPath: a.repo,
            indexedCommit: head,
            headCommit: head,
            isStale: false,
            runtimeHealth: { freshnessState: 'clean' },
            analysisSubmission: { status: 'not-needed' },
            embeddingsStatus: {
              status: 'ok',
              count: 3,
              actualModelHash: 'model',
              expectedModelHash: 'model',
            },
          }),
        },
      ],
    };
  }
  if (name === 'gn_context') {
    n++;
    if (process.env.FIXTURE_MODEL_LOAD && n === 1) {
      process.stderr.write('Embedding model ');
      await new Promise((resolve) => setImmediate(resolve));
      process.stderr.write('loaded\n');
    }
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            a.cursor
              ? { page: 'original continuation', request: a }
              : { page: n, continuationCursor: n === 1 ? 'original' : undefined, request: a },
          ),
        },
      ],
    };
  }
  return { isError: true, content: [{ type: 'text', text: 'unknown' }] };
});
await server.connect(new StdioServerTransport());
