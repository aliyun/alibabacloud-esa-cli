## ESA Configuration Guide

This document describes the structure, parameters, and example of the ESA (Edge Security Acceleration) project configuration file `esa.jsonc`, helping developers configure and manage ESA projects efficiently.

## Project configuration file (esa.jsonc)

`esa.jsonc` is the core configuration file of an ESA project. It defines the project name, description, dynamic function entry, static asset hosting strategy, and local development settings. Below are the details of each field.

### Parameter description

| **Parameter**         | **Description**                                                                                    |
| --------------------- | -------------------------------------------------------------------------------------------------- |
| **name**              | Target project name. If it exists, deployment goes into it; otherwise, a new project is created.   |
| **description**       | Project description. Optional, used to briefly document the purpose or functionality.              |
| **buildCommand**      | Application build command for cloud builds, e.g., `npm run build`.                                 |
| **installCommand**    | Dependency installation command for cloud builds, e.g., `npm ci`.                                  |
| **entry**             | Dynamic function entry file path, e.g.,`./src/index.ts`. Optional, set only when using a function. |
| **edgeFunctionFirst** | Request paths that the edge function handles before static asset lookup.                           |
| **assets**            | Static asset directory, HTML routing, and fallback strategy.                                       |
| **dev**               | Local development configuration. Optional; used to set dev server port and proxy.                  |

#### Field structure

- **name**: `string`
  - Project name. Required.
- **description**: `string`
  - Project description. Optional.
- **buildCommand**: `string`
  - Run your application build before submitting local assets with `esa-cli commit`.
- **installCommand**: `string`
  - Install any dependencies your local build needs before running it. `esa-cli commit` does not execute either project command.
- **entry**: `string`
  - Dynamic function entry file path, e.g., `./src/index.ts`. Optional.
  - Git builds resolve the entry relative to the project root selected in the console. It can point to another directory in the same repository. For uploads, the entry must stay within the extracted directory. The same limits apply to symlink targets.
  - Locally, `commit` resolves relative entries from the current working directory. `build` and `deploy` use the project root. An explicit `--root` takes precedence. Local entries can also be absolute paths.
- **edgeFunctionFirst** (`boolean` or `string[]`, optional)
  - Use `true` to run the edge function first for every request, or a list of paths and glob patterns such as `["/", "/index.html", "/api/*"]`. Omit this field or use `false` for default routing.
  - Local and cloud builds decode each path segment before interpreting wildcards. Both `"/files/*"` and `"/files/%2A"` use a wildcard. To match a literal asterisk, escape it with a backslash and write `"/files/\\*"` in `esa.jsonc`. Update existing literal `%2A` patterns before deploying.
- **assets**: `object`
  - Static asset hosting settings. Optional. Includes:
    - **directory**: `string`
      - Static asset paths such as `./dist` are relative to the project directory. A subproject can use `../shared` to reference another directory in the same Git repository. For uploads, paths and symlinks must stay within the extracted directory.
      - Omit the field or use an empty string to fall back to the console setting or a default directory. Whitespace-only paths are invalid. Empty subdirectories do not count as deployable files.
    - **htmlHandling** (optional `string`)
      - Controls HTML path rewrites and redirects. Supported values are `autoTrailingSlash` (default), `forceTrailingSlash`, `dropTrailingSlash`, and `none`. With `none`, the static asset handler looks up the exact path. [HTML handling](https://www.alibabacloud.com/help/en/edge-security-acceleration/esa/user-guide/html-processing)
    - **notFoundStrategy?**: `string`
      - Strategy when a request does not match any static asset. Accepted values:
        - `singlePageApplication`: Return `index.html` from the static directory with `200 OK` (suitable for SPAs).
        - `404Page`: Return `404.html` from the static directory with `404 Not Found`.
- **dev**: `object`
  - Local development settings. Optional. Includes:
    - **port**: `number`
      - Dev server port. Default: `18080`.
    - **localUpstream**: `string`
      - Local upstream proxy URL for development.

> Note: If both a function script and `assets.notFoundStrategy` are configured, navigation requests will not trigger the function script. A navigation request is sent when a user directly visits a page (e.g., entering a URL or clicking a link) and includes the header `Sec-Fetch-Mode: navigate`.

### JSONC example

Below is a typical `esa.jsonc` example for a Vite + React single-page application:

```jsonc
{
  "name": "vite-react-template",
  "assets": {
    "directory": "./dist",
    "notFoundStrategy": "singlePageApplication"
  },
  "dev": {
    "port": 18080
  }
}
```

#### Example notes

- **name**: Sets the project name to `vite-react-template`.
- **assets.directory**: Static asset directory is `./dist` (typical Vite build output).
- **assets.notFoundStrategy**: `singlePageApplication` returns `index.html` when not matched (SPA-friendly).
- **dev.port**: Dev server runs on port `18080`.

### Submit a prebuilt site to staging

After building the site locally, place its files in `dist/` and the edge function in `edge/home.js`. Both paths are relative to the project root.

```jsonc
{
  "name": "my-pages-site",
  "entry": "./edge/home.js",
  "edgeFunctionFirst": ["/", "/index.html"],
  "assets": {
    "directory": "./dist",
    "htmlHandling": "none"
  }
}
```

Run the following command from the project root. It bundles the edge function, packages the existing `dist/` files, and creates a code version for staging with the routing settings above. Deployment is a separate command.

```sh
esa-cli commit --environment staging --description "Prebuilt site"
```

To deploy that version to staging, replace `VERSION_ID` with the code version printed by `commit`.

```sh
esa-cli deploy --environment staging --version VERSION_ID
```

### Reference

- [Pages build and routing guide](https://help.aliyun.com/zh/edge-security-acceleration/esa/build-pages)
