import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import path from "path"
import { Skill } from "../../src/skill"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

process.env.MIMOCODE_DISABLE_BUILTIN_SKILLS = "true"
delete process.env.MIMOCODE_DISABLE_COMPOSE_SKILLS

const node = CrossSpawnSpawner.defaultLayer

const it = testEffect(Layer.mergeAll(Skill.defaultLayer, node))

const COMPOSE_SKILL_NAMES = [
  "compose:ask",
  "compose:brainstorm",
  "compose:debug",
  "compose:execute",
  "compose:feedback",
  "compose:merge",
  "compose:new-skill",
  "compose:parallel",
  "compose:plan",
  "compose:report",
  "compose:review",
  "compose:subagent",
  "compose:tdd",
  "compose:verify",
  "compose:worktree",
]

const composeSkills = (list: Skill.Info[]) => list.filter((s) => s.name.startsWith("compose:"))

describe("compose skill exposure via MIMOCODE_EXPOSE_COMPOSE_SKILLS", () => {
  it.live("compose skills are loaded into all() regardless of flag", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          delete process.env.MIMOCODE_EXPOSE_COMPOSE_SKILLS

          const skill = yield* Skill.Service
          const all = yield* skill.all()

          const found = composeSkills(all)
          expect(found.length).toBe(COMPOSE_SKILL_NAMES.length)
          for (const name of COMPOSE_SKILL_NAMES) {
            expect(all.find((s) => s.name === name)).toBeDefined()
          }
        }),
      { git: true },
    ),
  )

  it.live("compose skills are hidden from available() when flag is off", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          delete process.env.MIMOCODE_EXPOSE_COMPOSE_SKILLS

          const skill = yield* Skill.Service
          const available = yield* skill.available()

          expect(composeSkills(available)).toEqual([])
        }),
      { git: true },
    ),
  )

  it.live("compose skills are visible in available() when flag is on", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          process.env.MIMOCODE_EXPOSE_COMPOSE_SKILLS = "1"

          const skill = yield* Skill.Service
          const available = yield* skill.available()

          const found = composeSkills(available)
          expect(found.length).toBe(COMPOSE_SKILL_NAMES.length)
          for (const name of COMPOSE_SKILL_NAMES) {
            const item = available.find((s) => s.name === name)
            expect(item).toBeDefined()
            expect(item!.description).toBeTruthy()
          }

          delete process.env.MIMOCODE_EXPOSE_COMPOSE_SKILLS
        }),
      { git: true },
    ),
  )

  it.live("non-compose hidden skills remain hidden even when flag is on", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Bun.write(
              path.join(dir, ".mimocode", "skill", "secret-skill", "SKILL.md"),
              `---
name: secret-skill
description: A non-compose hidden skill.
hidden: true
---

# Secret Skill
`,
            ),
          )

          process.env.MIMOCODE_EXPOSE_COMPOSE_SKILLS = "1"

          const skill = yield* Skill.Service
          const available = yield* skill.available()

          expect(available.find((s) => s.name === "secret-skill")).toBeUndefined()

          const all = yield* skill.all()
          expect(all.find((s) => s.name === "secret-skill")).toBeDefined()

          delete process.env.MIMOCODE_EXPOSE_COMPOSE_SKILLS
        }),
      { git: true },
    ),
  )

  it.live("compose skill content is loadable via get()", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const skill = yield* Skill.Service
          const item = yield* skill.get("compose:tdd")

          expect(item).toBeDefined()
          expect(item!.content).toContain("Test-Driven Development")
          expect(item!.content).toContain("Watch it fail")
        }),
      { git: true },
    ),
  )

  it.live("flag toggle takes effect at call time without reload", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const skill = yield* Skill.Service

          delete process.env.MIMOCODE_EXPOSE_COMPOSE_SKILLS
          const offList = yield* skill.available()
          expect(composeSkills(offList)).toEqual([])

          process.env.MIMOCODE_EXPOSE_COMPOSE_SKILLS = "1"
          const onList = yield* skill.available()
          expect(composeSkills(onList).length).toBe(COMPOSE_SKILL_NAMES.length)

          delete process.env.MIMOCODE_EXPOSE_COMPOSE_SKILLS
          const offAgain = yield* skill.available()
          expect(composeSkills(offAgain)).toEqual([])
        }),
      { git: true },
    ),
  )
})
