import type { CatalogModel } from "./catalog"

export function seedModels(): Record<string, CatalogModel> {
  const seed = (id: string, name: string, levels: string[]): CatalogModel => ({
    id, name, npm: "@ai-sdk/google", reasoning: true, searches: true,
    limit: { context: 1_048_576, output: 65_536 },
    modalities: { input: ["text", "image", "audio", "video"], output: ["text"] },
    variants: Object.fromEntries(levels.map((level) => [level, { thinkingLevel: level }])),
  })
  return {
    "gemini-4-carbon": seed("gemini-4-carbon", "Gemini 4 Carbon", ["low", "medium", "high"]),
    "gemini-4-hydrogen": seed("gemini-4-hydrogen", "Gemini 4 Hydrogen", ["low", "medium", "high", "xhigh"]),
  }
}
