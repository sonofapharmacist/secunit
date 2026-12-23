import { describe, expect, test } from "bun:test"
import { selectMachineServer } from "../Inference"

const ollama = { machines: { laptop: { url: "https://box:11434/", model: "m1", api_key_env: "BOX_API_KEY", ca_file: "c.crt", disable_thinking: true } } }
const readCa = (p: string) => `PEM:${p}`

describe("selectMachineServer", () => {
  test("matches this hostname and reads its certificate", () => {
    expect(selectMachineServer(ollama, "laptop", undefined, readCa)).toEqual({ url: "https://box:11434", model: "m1", apiKeyEnv: "BOX_API_KEY", ca: "PEM:c.crt", disableThinking: true })
  })
  test("other machines keep the shared base_url", () => {
    expect(selectMachineServer(ollama, "your-pai-host", undefined, readCa)).toBeUndefined()
    expect(selectMachineServer({}, "laptop", undefined, readCa)).toBeUndefined()
  })
  test("PAI_PREFER_LOCAL_HOST wins", () => {
    expect(selectMachineServer(ollama, "laptop", "your-other-host", readCa)).toBeUndefined()
  })
  test("an unreadable certificate throws instead of skipping verification", () => {
    expect(() => selectMachineServer(ollama, "laptop", undefined, () => { throw new Error("ENOENT") })).toThrow()
  })
})
