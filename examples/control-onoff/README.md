# Simple light controller

> [!IMPORTANT]
> matter.js as library, along with all related tools (such as the Shell app) and examples, is not certified by the Connectivity Standards Alliance (CSA). They are provided solely to demonstrate the capabilities of our solution and to support testing and development.  Using matter.js does not certify your product — Connectivity Standards Alliance membership and product certification are required to release official Matter devices. For more details, see [A note on certification](https://github.com/matter-js/matter.js/blob/main/README.md#a-note-on-certification).

This is an example of a simple Matter controller.  A "controller" is a device that can add another device to a Matter
network.  This process is called "commissioning".

In this case the device can add another device that supports the "on/off" cluster and toggle it on or off.

This example uses the controller API of `@matter/node`, which is the API to use for new controllers: a controller
`ServerNode` whose commissioned devices are `ClientNode`s in `controller.peers`. While the controller runs, it
subscribes to and reconnects its commissioned devices automatically; this example exits after each command. The legacy `CommissioningController` API of `@project-chip/matter.js`,
which the other controller examples still use, is deprecated and will be removed in matter.js 0.19. The
[controller migration guide](https://github.com/matter-js/matter.js/blob/main/docs/MIGRATION_CONTROLLER_018.md) maps the legacy API to the new one and also covers
commissioning options, attribute and event changes, connection state and raw interactions.

## Usage

For general documentation about the CLI parameters or environment variables that can be used for matter.js please
refer to the [Examples README](../README.md#cli-usage). Each command starts the controller, runs and then exits; the
controller state is kept in the storage between the calls.

From a cloned matter.js repository:

```bash
npm run matter-control-onoff -- commission <pairing code>
npm run matter-control-onoff -- toggle <endpoint number>
npm run matter-control-onoff -- decommission
```

* `commission` commissions the device with the given manual pairing code and stores it as peer `device`.
* `toggle` connects to the commissioned device and invokes `Toggle` of the OnOff cluster on the given endpoint.
* `decommission` removes the controller's fabric from the device and deletes the peer.
