/**
 * The `echo` tool fixture the agent-loop specs drive.
 *
 * DSH 0.3.0 removed `defineContentToolFixture` (and `ctx.tools.schemas()`), and it also
 * stopped resolving Cordis services from an un-injected context: `ctx.tools` is
 * `undefined` on the root context, so a bare `ctx.tools.register(...)` throws
 * `Cannot read properties of undefined (reading 'register')`. A registration therefore
 * has to happen inside `ctx.inject(['tools'], …)`.
 *
 * The definition itself is ordinary: `defineTool` still takes the parameter DSL and now
 * requires the `output` half (`schema` + `render`), because a tool returns a value and the
 * renderer turns it into message content.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'

/** Register the `echo` fixture; resolves with the disposer once the service is there. */
export function registerEchoTool(ctx: Context): Promise<() => void> {
  return new Promise(resolve => {
    ctx.inject(['tools'], service => {
      const tool = defineTool({
        name: 'echo',
        description: 'echo fixture',
        parameters: { text: { type: 'string', required: true } },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: String((value as { text: string }).text) }],
        },
        execute: (args: { text: string }) => ({ text: `echo:${args.text}` }),
      })
      resolve(service.tools.register(tool) as () => void)
    })
  })
}
