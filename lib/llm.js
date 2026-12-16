// The agents' reasoning loop. With GEMINI_API_KEY set, Gemini picks the tools. Without it, the agent's
// own keyword router picks them, so every flow in the sample still runs.
//
// A tool can stop the loop (for example when the person has to approve something first). With Gemini
// the stopped turn comes back as `resume`: passing it to the next run continues from the call that
// stopped, so calls that already ran (a filed request, a raised ticket) are not made again.

import { GoogleGenAI } from '@google/genai';

export function createModel({ apiKey, model, tools, router }) {
  const ai = apiKey ? new GoogleGenAI({ apiKey }) : null;
  const declarations = tools.map(({ name, description, parameters }) => ({ name, description, parametersJsonSchema: parameters }));

  async function runGemini({ system, history, text, execTool, resume }) {
    const contents = resume ? resume.contents : [...history, { role: 'user', parts: [{ text }] }];
    let calls = resume ? resume.calls : [];
    let parts = resume ? resume.parts : [];
    for (let round = 0; round < 6; round += 1) {
      if (!calls.length) {
        const res = await ai.models.generateContent({
          model,
          contents,
          config: { systemInstruction: system, tools: [{ functionDeclarations: declarations }], temperature: 0.2 },
        });
        calls = res.functionCalls ?? [];
        if (!calls.length) return { reply: res.text?.trim() || 'Done.' };
        contents.push(res.candidates[0].content);
        parts = [];
      }
      for (let i = 0; i < calls.length; i += 1) {
        const out = await execTool(calls[i].name, calls[i].args ?? {});
        if (out.stop) return { stop: out.stop, resume: { contents, calls: calls.slice(i), parts } };
        parts.push({ functionResponse: { id: calls[i].id, name: calls[i].name, response: { result: out.result } } });
      }
      contents.push({ role: 'user', parts });
      calls = [];
    }
    return { reply: "I couldn't finish that in a few steps. Try asking for one thing at a time." };
  }

  return {
    kind: ai ? `gemini (${model})` : 'keyword router (no GEMINI_API_KEY)',

    async run({ system, history, text, context, execTool, resume }) {
      if (ai) return runGemini({ system, history, text, execTool, resume });
      return router({ text, context, execTool });
    },
  };
}

// Keeps a short conversation: only what the person said and what the agent answered.
export function remember(history, text, reply, max = 16) {
  history.push({ role: 'user', parts: [{ text }] }, { role: 'model', parts: [{ text: reply }] });
  while (history.length > max) history.shift();
}
