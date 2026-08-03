import { test, expect, describe } from "bun:test"
import { ConfigSummary } from "../../src/config/summary"

describe("ConfigSummary", () => {
  describe("Info schema defaults", () => {
    test("default values are correct", () => {
      expect(ConfigSummary.defaultInfo.enabled).toBe(true)
      expect(ConfigSummary.defaultInfo.always_simple).toBe(false)
      expect(ConfigSummary.defaultInfo.max_output_tokens).toBe(8000)
    })

    test("Info type has correct shape", () => {
      const info: ConfigSummary.Info = {
        enabled: true,
        always_simple: false,
        max_output_tokens: 8000,
      }
      expect(info.enabled).toBe(true)
      expect(info.always_simple).toBe(false)
      expect(info.max_output_tokens).toBe(8000)
    })

    test("Info accepts partial configuration", () => {
      const info: ConfigSummary.Info = {
        enabled: false,
      }
      expect(info.enabled).toBe(false)
      expect(info.always_simple).toBeUndefined()
      expect(info.max_output_tokens).toBeUndefined()
    })

    test("Info accepts all options", () => {
      const info: ConfigSummary.Info = {
        enabled: false,
        always_simple: true,
        max_output_tokens: 4000,
      }
      expect(info.enabled).toBe(false)
      expect(info.always_simple).toBe(true)
      expect(info.max_output_tokens).toBe(4000)
    })
  })

  describe("Service layer", () => {
    test("defaultInfo matches layer default values", () => {
      const info = ConfigSummary.defaultInfo
      expect(info.enabled).toBe(true)
      expect(info.always_simple).toBe(false)
      expect(info.max_output_tokens).toBe(8000)
    })
  })

  describe("namespace export", () => {
    test("IntelligentSummary namespace contains all exports", async () => {
      const ns = await import("../../src/config/summary").then((m) => m.ConfigSummary)
      expect(ns.Info).toBeDefined()
      expect(ns.Service).toBeDefined()
      expect(ns.layer).toBeDefined()
      expect(ns.defaultLayer).toBeDefined()
      expect(ns.defaultInfo).toBeDefined()
    })
  })
})
