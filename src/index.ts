import { defaultDeps } from "./deps"
import { createPlugin, type PluginInput } from "./plugin"

export const AgyPlugin = async (input: PluginInput, options?: unknown) => createPlugin(input, defaultDeps(input.directory), options)
