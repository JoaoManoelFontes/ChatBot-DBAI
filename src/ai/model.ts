import { openai as aiModel } from '@ai-sdk/openai'

export const openai = aiModel('gpt-4o-mini', { structuredOutputs: true })
