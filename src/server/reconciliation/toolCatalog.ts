import type { McpServer, ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js'
import { ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'

type Input = z.ZodTypeAny | z.ZodRawShape

function inputSchema(input: Input, root?: { branch: string; fields: readonly string[] }): Tool['inputSchema'] {
  const schema = input instanceof z.ZodType ? input : z.object(input)
  // The SDK normalizes top-level unions to an empty object and its converter
  // emits shared-property references. Publish directly from the original Zod
  // schema instead; SDK registration still owns tools/call input validation.
  const { $schema: _dialect, ...json } = zodToJsonSchema(schema, { $refStrategy: 'none', pipeStrategy: 'input' })
  if (schema instanceof z.ZodDiscriminatedUnion && 'anyOf' in json) {
    const { anyOf, ...rest } = json
    const branches = anyOf as Array<{ properties: NonNullable<Tool['inputSchema']['properties']>; required?: string[] }>
    const selectedIndex = schema.options.findIndex((option: z.AnyZodObject) => option.shape[schema.discriminator].value === root?.branch)
    const selected = branches[selectedIndex]
    const properties = Object.fromEntries(Object.entries(selected?.properties ?? {}).filter(([name]) => root?.fields.includes(name)))
    const required = branches[0]?.required?.filter(name => branches.every(branch => branch.required?.includes(name))) ?? []
    // A root property must accept that field's shapes in every branch. For
    // example, a Jira date-only check-in shares its name with a legacy timestamp.
    for (const name of Object.keys(properties)) {
      const schemas = new Map(branches.filter(branch => Object.hasOwn(branch.properties, name)).map(branch => {
        const field = branch.properties[name]
        return [JSON.stringify(field), field] as const
      }))
      if (schemas.size > 1) properties[name] = { anyOf: [...schemas.values()] }
    }
    properties[schema.discriminator] = { type: 'string', enum: schema.options.map((option: z.AnyZodObject) => option.shape[schema.discriminator].value) }
    return { ...rest, type: 'object', properties, ...(root ? { required } : {}), oneOf: anyOf }
  }
  return { ...json, type: 'object' }
}

/** One registration path for the catalog and the SDK's authoritative handlers. */
export function createToolCatalog(server: McpServer) {
  const tools: Tool[] = []
  return {
    registerTool<Args extends Input>(name: string, config: Pick<Tool, 'description' | 'annotations'> & { inputSchema: Args; discoverySchema?: Input }, handler: ToolCallback<Args>, root?: { branch: string; fields: readonly string[] }) {
      const registered = server.registerTool(name, config, handler)
      // No tool supports task execution. Omission also keeps the catalog valid
      // for 2026-07-28, whose Tool shape removed the legacy execution field.
      tools.push({ name, description: config.description, inputSchema: inputSchema(config.discoverySchema ?? config.inputSchema, root), annotations: config.annotations })
      return registered
    },
    publish() {
      server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))
    },
  }
}

export type ToolRegistrar = Pick<ReturnType<typeof createToolCatalog>, 'registerTool'>
