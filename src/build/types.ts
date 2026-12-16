/** The parser must not fill omitted options with defaults before resolution. */
export interface BuildOptions {
  framework?: string | null;
  installCommand?: string;
  buildCommand?: string;
  assetsDirectory?: string;
  erEntry?: string;
  entry?: string;
  backendEntry?: string;
  minify?: boolean;
  skipFunctionBuild?: boolean;
  prebuilt?: boolean;
}

/** Compatibility for freshly copied init templates whose output is unknown until build. */
export interface InitBuildDefaults {
  inferTemplateAssets?: boolean;
}

export interface PlanInput {
  projectRoot: string;
  projectConfig?: Record<string, unknown> | null;
  cliOptions?: BuildOptions;
  consoleOptions?: BuildOptions;
  detectedDefaults?: BuildOptions;
  sourceOrigin?: 'git' | 'upload' | 'local';
  contentKind?: 'source' | 'assets' | 'er';
  environment?: { nodeVersion?: string; platform?: string; arch?: string };
  capabilities?: { efc?: boolean };
  limits?: {
    maxAssetFiles?: number;
    maxSingleAssetBytes?: number;
    maxZipBytes?: number;
  };
  requestMode?: boolean;
}

export type ConfigSource = 'cli' | 'config' | 'console' | 'default' | 'none';

export interface BuildCommand {
  kind: 'custom' | 'script' | 'native' | 'none';
  command: string;
  script?: string;
  source: ConfigSource;
}

export interface BuildPlan {
  frameworkMode: 'legacy' | 'preset' | 'others' | 'unsupported';
  framework?: string;
  frameworkSource: ConfigSource;
  frameworks: string[];
  hasPackageJson: boolean;
  renderMode?: 'static' | 'server';
  packageManager: string;
  nodeVersion: string;
  nodeVersionRequirement?: string;
  tasks: Array<
    | 'application'
    | 'backend'
    | 'meta'
    | 'handlers'
    | 'er'
    | 'assets'
    | 'language'
  >;
  build: BuildCommand;
  install: {
    command: string;
    source: ConfigSource;
    required: boolean;
    requiredByEr?: boolean;
  };
  needsApplicationBuild: boolean;
  allowStandaloneHandlers: boolean;
  legacyEfcFallback?: { build: BuildCommand; install: string };
  language?: { framework?: string | null };
  requiresEfc: boolean;
  assetsDirectory: string;
  assetsSource: ConfigSource;
  erEntry: string;
  erEntrySource: ConfigSource;
  backendEntry?: string;
  backendEntrySource: ConfigSource;
  minify: boolean;
  skipFunctionBuild: boolean;
  prebuilt: boolean;
  conflicts: string[];
  warnings: string[];
  skipped: string[];
}
