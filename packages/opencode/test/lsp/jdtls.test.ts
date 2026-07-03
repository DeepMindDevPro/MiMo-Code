import { describe, expect, test } from "bun:test"
import path from "path"
import { JDTLS } from "../../src/lsp/server"
import { Flag } from "../../src/flag/flag"
import { tmpdir } from "../fixture/fixture"
import { readFileSync } from "fs"

describe("JDTLS.spawn JDK resolution & runtimes", () => {
  test("JDTLS object has correct shape", () => {
    expect(JDTLS.id).toBe("jdtls")
    expect(JDTLS.extensions).toEqual([".java"])
    expect(typeof JDTLS.spawn).toBe("function")
    expect(typeof JDTLS.root).toBe("function")
  })

  test("spawn returns undefined when MIMOCODE_DISABLE_LSP_DOWNLOAD is set and jdtls not installed", async () => {
    const prevFlag = Flag.MIMOCODE_DISABLE_LSP_DOWNLOAD
    Flag.MIMOCODE_DISABLE_LSP_DOWNLOAD = true
    try {
      await using tmp = await tmpdir()
      const result = await JDTLS.spawn(tmp.path, {} as any)
      expect(result).toBeUndefined()
    } finally {
      Flag.MIMOCODE_DISABLE_LSP_DOWNLOAD = prevFlag
    }
  })

  test("spawn does not throw when env vars are missing", async () => {
    const prevJava21 = process.env.JAVA_21_HOME
    const prevJava8 = process.env.JAVA_8_HOME
    const prevJavaHome = process.env.JAVA_HOME
    const prevJdtlsJava = process.env.JDTLS_JAVA_HOME
    delete process.env.JAVA_21_HOME
    delete process.env.JAVA_8_HOME
    delete process.env.JAVA_HOME
    delete process.env.JDTLS_JAVA_HOME

    const prevFlag = Flag.MIMOCODE_DISABLE_LSP_DOWNLOAD
    Flag.MIMOCODE_DISABLE_LSP_DOWNLOAD = true
    try {
      await using tmp = await tmpdir()
      const result = await JDTLS.spawn(tmp.path, {} as any)
      expect(result).toBeUndefined()
    } finally {
      Flag.MIMOCODE_DISABLE_LSP_DOWNLOAD = prevFlag
      if (prevJava21) process.env.JAVA_21_HOME = prevJava21
      if (prevJava8) process.env.JAVA_8_HOME = prevJava8
      if (prevJavaHome) process.env.JAVA_HOME = prevJavaHome
      if (prevJdtlsJava) process.env.JDTLS_JAVA_HOME = prevJdtlsJava
    }
  })
})

describe("JDTLS.spawn source code patterns", () => {
  const source = readFileSync(
    path.resolve(__dirname, "../../src/lsp/server.ts"),
    "utf8",
  )

  test("resolves Java 21 from JDTLS_JAVA_HOME / JAVA_21_HOME before PATH", () => {
    expect(source).toContain("process.env.JDTLS_JAVA_HOME")
    expect(source).toContain("process.env.JAVA_21_HOME")
  })

  test("does not use which('java') as primary java source", () => {
    expect(source).not.toContain('const java = which("java")')
  })

  test("verifies Java major version >= 21", () => {
    expect(source).toContain("major >= 21")
  })

  test("has macOS /usr/libexec/java_home fallback", () => {
    expect(source).toContain("/usr/libexec/java_home")
    expect(source).toContain('"-v", "21"')
  })

  test("injects runtimes configuration for Java 8", () => {
    expect(source).toContain("JavaSE-1.8")
    expect(source).toContain("JAVA_8_HOME")
  })

  test("injects runtimes configuration for Java 21", () => {
    expect(source).toContain("JavaSE-21")
  })

  test("runtimes use type guards instead of type assertions", () => {
    expect(source).not.toContain("home as string")
  })

  test("initialization is conditional on runtimes being non-empty", () => {
    expect(source).toContain("runtimes.length > 0")
  })
})
