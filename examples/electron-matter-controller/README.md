# Matter Electron Example Application

> [!WARNING]
> This example uses the legacy controller API (`CommissioningController` and `PairedNode` of `@project-chip/matter.js`). That API is deprecated and will be removed in matter.js 0.19. New controllers should use the controller API of `@matter/node`: a controller `ServerNode` whose commissioned devices are `ClientNode`s in `peers`. See the [control-onoff example](https://github.com/matter-js/matter.js/blob/main/examples/control-onoff) for that API and the [controller migration guide](https://github.com/matter-js/matter.js/blob/main/docs/MIGRATION_CONTROLLER_018.md) for how to move existing code.

This example application demonstrates a simple Matter controller using Electron and can be seen as a simple Proof-of-Concept to show the functionality of the matter.js library.

> [!IMPORTANT]
> This application is **not** available via the project creator right now. So to get the code, please clone the repository and copy the files into an own directory.
> Please also update the matter.js dependency as needed to any current 0.16.x version or higher

* Windows, macOS, Linux (Cross platform)
* Electron
* Vite
* React
* Typescript
* Bootstrap CSS

## Installation

```shell
npm install
```

## Executing

```shell
npm start
```
