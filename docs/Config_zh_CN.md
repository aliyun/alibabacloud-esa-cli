# ESA 配置文件说明

本文档介绍 ESA（Edge Security Acceleration）项目的配置文件 `esa.jsonc` 的结构、参数说明及示例，旨在帮助开发者快速配置和管理 ESA 项目。

## 项目配置文件（esa.jsonc）

`esa.jsonc` 是 ESA 项目的核心配置文件，用于定义项目的名称、描述、入口文件、静态资源托管方式以及本地开发工具的配置。以下是配置文件中各字段的详细说明。

### 参数说明

| **参数**              | **说明**                                                                        |
| --------------------- | ------------------------------------------------------------------------------- |
| **name**              | 目标项目名称。若项目已存在，则部署到该项目；若不存在，则以此名称创建新项目。    |
| **description**       | 项目描述，可选字段，用于简要说明项目功能或用途。                                |
| **buildCommand**      | 云构建使用的应用构建命令，例如 `npm run build`。                                |
| **installCommand**    | 云构建使用的依赖安装命令，例如 `npm ci`。                                       |
| **entry**             | 动态函数入口文件路径，例如 `./src/index.ts`。可选字段，用于指定动态函数的入口。 |
| **edgeFunctionFirst** | 指定哪些请求优先进入边缘函数。                                                  |
| **assets**            | 静态资源目录、HTML 路由和未命中资源时的处理策略。                               |
| **dev**               | 本地开发工具配置，可选字段，用于设置开发服务器端口和代理地址。                  |

#### 字段结构

- **name**: `string`
  - 项目名称，必填字段，用于标识项目。
- **description**: `string`
  - 项目描述，可选字段，用于记录项目的功能或用途。
- **buildCommand**: `string`
  - 用 `esa-cli commit` 提交本地产物前，请先自行构建应用。
- **installCommand**: `string`
  - 请先安装本地构建需要的依赖。`esa-cli commit` 不执行项目的安装命令或构建命令。
- **entry**: `string`
  - 动态函数入口文件路径，例如 `./src/index.ts`。可选字段，仅在需要动态函数时配置。
  - 在 Git 云构建中，入口相对于控制台选择的项目根目录解析，可以指向同一仓库的其他目录。文件上传项目的入口必须位于解压目录内。软链接的实际目标也须满足对应限制。
  - 本地 `commit` 从当前工作目录解析相对入口，`build` 和 `deploy` 从项目根目录解析。显式指定 `--root` 时以该目录为准。本地也可以指定绝对路径。
- **edgeFunctionFirst**（可选，`boolean` 或 `string[]`）
  - 设为 `true` 时，所有请求优先进入边缘函数。也可传入路径或 glob 模式数组，例如 `["/", "/index.html", "/api/*"]`。省略此项或设为 `false` 时，沿用默认路由。
  - 本地和云构建都先解码每个路径段，再识别通配符。`"/files/*"` 和 `"/files/%2A"` 都会按通配符匹配。要匹配字面星号，请用反斜杠转义，在 `esa.jsonc` 中写成 `"/files/\\*"`。如果原来用 `%2A` 匹配字面星号，请在部署前更新配置。
- **assets?**: `object`
  - 静态资源托管配置，可选字段，包含以下子字段：
    - **directory**: `string`
      - 静态资源目录相对于项目目录解析，例如 `./dist`。子项目可以用 `../shared` 引用同一 Git 仓库内的共享目录。上传项目的路径和软链接必须留在解压目录内。
      - 省略或填写空字符串时，继续查找控制台配置或默认目录。仅含空白字符的路径会报错。空子目录不算可部署文件。
    - **htmlHandling**（可选，`string`）
      - 控制 HTML 路径的重写和重定向。支持 `autoTrailingSlash`（默认）、`forceTrailingSlash`、`dropTrailingSlash` 和 `none`。设为 `none` 时，静态资源按请求路径精确匹配。[HTML 处理](https://help.aliyun.com/zh/edge-security-acceleration/esa/user-guide/html-processing)
    - **notFoundStrategy**: `string`
      - 当请求路径未匹配到静态资源时的处理策略，可选值：
        - `singlePageApplication`: 返回静态目录中的 `index.html`，状态码为 `200 OK`（适用于单页应用）。
        - `404Page`: 返回静态目录中的 `404.html`，状态码为 `404 Not Found`。
- **dev**: `object`
  - 本地开发工具配置，可选字段，包含以下子字段：
    - **port?**: `number`
      - 开发服务器端口，默认值为 `18080`。
    - **localUpstream?**: `string`
      - 本地上游代理地址，用于本地开发时的代理设置。

> 如果希望浏览器导航请求触发边缘函数，请省略 `assets.notFoundStrategy`。配置该策略会让含 `Sec-Fetch-Mode: navigate` 的请求优先应用静态回退。

### JSONC 示例

以下是一个典型的 `esa.jsonc` 配置文件示例，展示了如何配置一个基于 Vite 和 React 的单页应用项目：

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

#### 示例说明

- **name**: 指定项目名称为 `vite-react-template`。
- **assets.directory**: 静态资源托管目录为 `./dist`，通常是 Vite 构建后的输出目录。
- **assets.notFoundStrategy**: 配置为 `singlePageApplication`，表示未找到资源时返回 `index.html`，适用于单页应用。
- **dev.port**: 本地开发服务器运行在端口 `18080`。

### 将预构建站点提交为测试版本

在本地构建站点后，将静态产物放在 `dist/` 中，边缘函数入口放在 `edge/home.js`。两处路径均相对于项目根目录。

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

在项目根目录执行以下命令。CLI 会编译边缘函数、打包已有的 `dist/` 文件，并使用上述路由配置创建绑定到测试环境的代码版本。创建完成后，CLI 会输出版本号。

```sh
esa-cli commit --environment staging --description "Prebuilt site"
```

要将该版本部署到测试环境，将 `VERSION_ID` 替换为 `commit` 输出的代码版本号，再执行以下命令。

```sh
esa-cli deploy --environment staging --version VERSION_ID
```

### 相关文档

- [Pages 构建和路由指南](https://help.aliyun.com/zh/edge-security-acceleration/esa/build-pages)
