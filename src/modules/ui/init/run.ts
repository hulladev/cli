import { getStringOption } from "@/app/options"
import { commandOk } from "@/app/result"
import type { CommandContext, CommandModule, ParserResult } from "@/app/types"
import {
  getProjectRootFromConfigPath,
  normalizePath,
  normalizeProjectRelativePath,
  readUIConfig,
  writeUIConfig,
} from "@/modules/ui/config"
import { log } from "@/terminal/prompts/log"
import { select } from "@/terminal/prompts/select"
import { text } from "@/terminal/prompts/text"
import { isAbsolute, relative } from "path"
import {
  buildFormatterPostAddCommand,
  parseKnownPostAddFormatter,
} from "../add/services/dependencies"
import {
  buildFrameworkInstalls,
  findMatchesForComponent,
} from "../add/services/selection"
import { missingComponentMessage } from "../list/catalog"
import { postHooks, runUiHooks } from "../shared/hooks"
import { createUiCopyTask } from "./services/copy-files"
import { createUiDepsTask } from "./services/dependencies"
import { createUiGlobalStylesTask } from "./services/global-styles"
import { createUiInstallTask } from "./services/install-plan"
import { createUiTsconfigTask } from "./services/tsconfig-plan"
import { createUiViteTask } from "./services/vite"

export async function runUiInit({
  context,
}: {
  context: CommandContext
  result: ParserResult["commands"]["ui"]["commands"]["init"]
}) {
  const config = context.config
  const loadedUIConfig = await readUIConfig(config)
  const projectRoot = getProjectRootFromConfigPath(config.path)
  await runUiHooks({
    config: loadedUIConfig.data,
    phase: "pre",
    operation: "init",
    projectRoot,
    files: [],
  })
  const {
    selectedFrameworks,
    installDrafts,
    copyContexts,
    sharedDependencies,
    sharedDevDependencies,
  } = await createUiInstallTask({
    config,
    uiConfig: loadedUIConfig.data,
    options: {
      source: getStringOption(context.parserResult, "source"),
      framework: getStringOption(context.parserResult, "framework"),
      codeRoot: getStringOption(context.parserResult, "code-root"),
      componentsRoot: getStringOption(context.parserResult, "components-root"),
      copyRoot: getStringOption(context.parserResult, "copy-root"),
    },
  })
  // A first-use add must validate its names against the selected library before
  // initialization writes aliases, bootstrap files, styles, or dependencies.
  const adding = context.parserResult.commands.ui.commands.add
  const values = adding.arguments.components?.value
  if (adding.detected && Array.isArray(values) && values.length) {
    const frameworks = await buildFrameworkInstalls(config, installDrafts)
    const explicitFramework =
      getStringOption(context.parserResult, "framework") ?? null
    const missing = values
      .map((value: string) => value.trim().toLowerCase())
      .filter(
        (componentInput: string) =>
          componentInput &&
          !findMatchesForComponent({
            frameworkInstalls: frameworks,
            componentInput,
            explicitFramework,
          }).length
      )
    if (missing.length)
      throw new Error(
        await missingComponentMessage({ missing, frameworks, setup: true })
      )
  }
  const explicitPostAdd = getStringOption(
    context.parserResult,
    "post-add-command"
  )
  let post = loadedUIConfig.data.hooks?.post
  if (explicitPostAdd !== undefined)
    post = explicitPostAdd === "none" ? [] : [explicitPostAdd.trim()]
  else if (post === undefined && loadedUIConfig.data.postAddUpdateStep)
    post = postHooks(loadedUIConfig.data, "init")
  else if (post === undefined) {
    const selected = await promptPostAddUpdateStep(projectRoot, "")
    post = selected
      ? [
          {
            command: selected,
            preview: parseKnownPostAddFormatter(selected) !== null,
          },
        ]
      : []
  }
  const hooks = { ...loadedUIConfig.data.hooks, post }

  const tsconfigSelection = await createUiTsconfigTask({ selectedFrameworks })
  const buildConfigPaths = await createUiViteTask({
    frameworks: selectedFrameworks,
  })
  const copySummary = await createUiCopyTask({ config, copyContexts })
  const globalStylePaths = await createUiGlobalStylesTask({
    frameworks: selectedFrameworks,
  })
  await createUiDepsTask({
    config,
    projectRoot,
    dependencies: sharedDependencies,
    devDependencies: sharedDevDependencies,
  })

  const normalizedFrameworkTsconfigs = Object.fromEntries(
    Object.entries(tsconfigSelection.frameworkPaths).map(
      ([id, tsconfigPath]) => [
        id,
        toProjectRelativePath(tsconfigPath, projectRoot),
      ]
    )
  )

  const normalizedRootPath = tsconfigSelection.rootPath
    ? toProjectRelativePath(tsconfigSelection.rootPath, projectRoot)
    : undefined

  const updatedInstalls = installDrafts.map((draft) => ({
    sourceUrl: draft.sourceUrl,
    libraryName: draft.libraryName,
    ...(draft.composer ? { composer: draft.composer } : {}),
    codeRoot: draft.codeRoot,
    componentsRoot: draft.componentsRoot,
    copyFilesRoot: draft.copyFilesRoot,
    ...(normalizedRootPath ? { rootTsconfigPath: normalizedRootPath } : {}),
    frameworks: draft.frameworks.map((framework) => ({
      name: framework.name,
      templatePath: framework.templatePath,
      outputPath: framework.outputPath,
      tsconfigPath:
        normalizedFrameworkTsconfigs[framework.id] ?? "tsconfig.json",
    })),
  }))

  const replacedSourceUrls = new Set(
    installDrafts.flatMap((item) => [
      item.sourceUrl,
      ...(item.previousSourceUrl ? [item.previousSourceUrl] : []),
    ])
  )
  const source = getStringOption(context.parserResult, "source")
  const retainedInstalls =
    source === undefined
      ? loadedUIConfig.data.installs.filter(
          (item) => !replacedSourceUrls.has(item.sourceUrl)
        )
      : []

  await writeUIConfig(loadedUIConfig.path, {
    ...loadedUIConfig.data,
    sources: source === undefined ? loadedUIConfig.data.sources : [source],
    installs: [...retainedInstalls, ...updatedInstalls],
    postAddUpdateStep: "",
    hooks,
  })

  const changedFilePaths = [
    ...new Set([
      ...tsconfigSelection.changedPaths,
      ...buildConfigPaths,
      ...copySummary.changedFilePaths,
      ...globalStylePaths,
      loadedUIConfig.path,
    ]),
  ]
  await runUiHooks({
    config: { ...loadedUIConfig.data, hooks },
    phase: "post",
    operation: "init",
    projectRoot,
    files: changedFilePaths,
  })

  if (
    updatedInstalls.some(({ libraryName }) => libraryName === "@hulla/ui") &&
    !loadedUIConfig.data.installs.some(
      ({ libraryName }) => libraryName === "@hulla/ui"
    )
  ) {
    log.info(
      "Using a coding agent? Install the @hulla/ui skill in your app with npx skills add hulladev/skills --skill ui"
    )
  }

  return commandOk("UI command executed", { changedFilePaths })
}

async function promptPostAddUpdateStep(
  projectRoot: string,
  initial: Awaited<ReturnType<typeof readUIConfig>>["data"]["postAddUpdateStep"]
): Promise<
  Awaited<ReturnType<typeof readUIConfig>>["data"]["postAddUpdateStep"]
> {
  const prettierCommand = await buildFormatterPostAddCommand({
    projectRoot,
    formatter: "prettier",
  })
  const oxfmtCommand = await buildFormatterPostAddCommand({
    projectRoot,
    formatter: "oxfmt",
  })
  const selectedType = await select<
    "prettier" | "oxfmt" | "custom-command" | "none"
  >({
    message:
      "Choose a post-operation command (for example formatting, checks or code generation)",
    initialValue: getInitialPostStepChoice(initial),
    options: [
      {
        label: "prettier on changed files",
        value: "prettier",
        hint: prettierCommand,
      },
      {
        label: "oxfmt on changed files",
        value: "oxfmt",
        hint: oxfmtCommand,
      },
      { label: "Custom command", value: "custom-command" },
      { label: "No post add/update step", value: "none" },
    ],
  })

  if (selectedType === "prettier") {
    return prettierCommand
  }
  if (selectedType === "oxfmt") {
    return oxfmtCommand
  }
  if (selectedType === "none") {
    return ""
  }

  const command = await text({
    message: "Enter custom command (use {files} placeholder for changed files)",
    placeholder: "eslint --fix {files}",
    ...(initial ? { initialValue: initial } : {}),
    validate: (value) =>
      value && value.trim().length > 0 ? undefined : "Command is required",
  })

  return command.trim()
}

function getInitialPostStepChoice(
  command: Awaited<ReturnType<typeof readUIConfig>>["data"]["postAddUpdateStep"]
): "prettier" | "oxfmt" | "custom-command" | "none" {
  const normalized = command.trim()
  if (!normalized) {
    return "none"
  }
  if (
    normalized === "prettier --write {files}" ||
    normalized === "npx prettier --write {files}" ||
    normalized === "bunx prettier --write {files}"
  ) {
    return "prettier"
  }
  if (
    normalized === "oxfmt {files}" ||
    normalized === "npx oxfmt {files}" ||
    normalized === "bunx oxfmt {files}"
  ) {
    return "oxfmt"
  }
  return "custom-command"
}

function toProjectRelativePath(path: string, projectRoot: string): string {
  const normalized = normalizePath(path)
  if (isAbsolute(normalized)) {
    return normalizeProjectRelativePath(relative(projectRoot, normalized))
  }
  return normalizeProjectRelativePath(normalized)
}

export const uiInitRunner: CommandModule["run"] = runUiInit
