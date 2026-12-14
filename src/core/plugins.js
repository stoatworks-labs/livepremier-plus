/*
 * Plugins: what this app is made of, and which parts are switched on.
 *
 * Every feature is described here as a **plugin** — an id, what it is, where
 * it lives, and what it needs — and whether it is on is a setting like any
 * other. The list an operator sees in the app is generated from this table
 * rather than written a second time by hand; the in-app list had drifted nine
 * features behind the code before it existed. See docs/PLUGINS.md.
 *
 * ## Hosted, every one
 *
 * Each built-in lives in `plugins/<id>/` with a `server` and/or `client` half,
 * named in its manifest, and is loaded through the plugin hosts
 * (`server/plugin-host.js`, `src/ui/plugin-host.js`) exactly as a plugin
 * written by somebody else is. Companion was the first to move, in the pilot;
 * the setup file was the last. A manifest with neither half would be a
 * feature wired in by hand, which is what this layout exists to stop — the
 * tests check that none is left.
 *
 * ## Present, and active
 *
 * Two different switches, and both stay. A plugin being **enabled** means the
 * feature exists at all: its sidebar entry or tab, its routes, its background
 * service. Some features also have their own **active** switch — "Listen for
 * OSC", "Connect to a Companion" — which only means anything while the plugin
 * is enabled. Disabling OSC input removes the listener and its settings card;
 * enabling it brings the card back with the listener still off, as it always
 * starts.
 *
 * ## What is not a plugin
 *
 * The proxy and socket relay, the setup page, the store mirror, the settings
 * page itself, `/__lpp/status`, `/__lpp/device`, `/__lpp/settings`,
 * `/__lpp/awj`, `/__lpp/plugins` and `/__lpp/addresses`. Switching any of those
 * off would leave no way to switch it back on, or no app.
 *
 * `core/` runs in the browser and in Node, so this file has no DOM and no I/O:
 * the server consults it to gate routes and services, and the page consults it
 * to gate panels and page decorations.
 */

/** The plugin API this build speaks. A plugin asking for a newer one is refused. */
export const API_VERSION = 1;

/**
 * The built-in plugins, in the order the app presents them.
 *
 * `requires.capabilities` are platform facts (`core/platform.js`): a feature
 * the switcher cannot support is not offered whatever this says.
 * `requires.plugins` are other plugins this one cannot work without; switch one
 * of those off and this one goes with it, and says why.
 */
export const BUILTINS = [
  {
    id: 'edit',
    name: 'Edit',
    where: 'Sidebar, under PLUS',
    description: 'The Screens / Aux. layout with one row, on neither bus. Programme a look, then save it into a real memory.',
    requires: { capabilities: ['layerProperties'] },
    /* Its one route is where it always was. */
    routeBase: '/memory',
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'companion',
    name: 'Companion',
    where: 'Sidebar, under PLUS',
    description: 'A Bitfocus Companion: its buttons drawn and pressable here, buttons pressed by a cue or a memory recall, its editor on this address, and the connections that belong in the show for this switcher.',
    /* Hosted: plugins/companion/, loaded through the plugin hosts. */
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'control',
    name: 'Control API',
    where: 'No panel: routes under /__lpp/control, for the LivePremier Plus Companion module',
    description: 'Companion, or anything that speaks HTTP, runs the Timeline, Layer Lock, Layer Groups, the Console and your variables through the open page, and hears which cue is standing by.',
    /* Off until it has been used on a show: it lets another machine GO the stack. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'vpu-map',
    name: 'VPU Map',
    where: 'Sidebar, under PLUS',
    description: 'Which mixers each screen is using, running against staged.',
    requires: { capabilities: ['vpuMap'] },
    client: 'client.js'
  },
  {
    id: 'console',
    name: 'Console',
    where: 'A tab on Screens / Aux., behind ⋯ when the strip is full',
    description: 'A command line over the device — takes, preset recalls, layer moves.',
    requires: { capabilities: ['console'] },
    client: 'client.js'
  },
  {
    id: 'timeline',
    name: 'Timeline',
    where: 'A tab on Screens / Aux., behind ⋯ when the strip is full',
    description: 'A theatre cue stack with GO, fades and a standby cue.',
    requires: { capabilities: ['cueStack'] },
    /* Its stack is where it always was. */
    routeBase: '/stack',
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'timecode',
    name: 'Timecode',
    where: 'Settings, and the Timeline',
    description: 'Fire cues from MIDI Time Code, LTC on an audio input, or a timecode pushed to this app.',
    requires: { capabilities: ['cueStack'], plugins: ['timeline'] },
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'memories',
    name: 'Memories',
    where: 'Sidebar, under PLUS',
    description: 'Every memory bank in one list, with recall, save, rename and erase — and a window of its own.',
    requires: { capabilities: ['cueStack'] },
    client: 'client.js'
  },
  {
    id: 'layer',
    name: 'Layer',
    where: 'A tab on Screens / Aux., behind ⋯ when the strip is full',
    description: 'Every property of a named layer, generated from the device’s own parameter catalogue.',
    requires: { capabilities: ['layerProperties'] },
    client: 'client.js'
  },
  {
    id: 'layer-names',
    name: 'Layer names',
    where: 'The Layer tab, and every layer list',
    description: 'Name a layer and the name shows in the vendor’s own lists — the switcher has nowhere to keep one.',
    requires: { capabilities: ['layerGroups'] },
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'layer-groups',
    name: 'Layer Groups',
    where: 'Sidebar, under PLUS, and a Groups tab',
    description: 'Several layers, across screens, driven as one — and a gang that follows a change to any of them.',
    requires: { capabilities: ['layerGroups'] },
    /* Where the groups always were: a route base moved rather than a URL. */
    routeBase: '/groups',
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'layer-lock',
    name: 'Layer Lock',
    where: 'Sidebar, under PLUS',
    description: 'Lock a layer so a take leaves it where it is, or take one layer (or one group) alone.',
    requires: { capabilities: ['layerGroups'] },
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'preview-lock',
    name: 'Preview lock during takes',
    where: 'The PRW padlock on each screen card',
    description: 'Shuts a screen’s PRW padlock while it transitions, so a memory recalled straight after TAKE is refused instead of riding the take onto program — and makes this app’s own cues and recalls wait for the take to land.',
    requires: { capabilities: ['screens'] },
    /* It presses a padlock in the vendor's own UI on every take, which an
       operator should choose rather than find. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'pixel-map',
    name: 'Pixel Map',
    where: 'A tab on Screens / Aux., behind ⋯ when the strip is full, and over each screen card',
    description: 'An image from the switcher’s library laid over a screen’s preview as a mask, so you see what the LED wall will show of each layer. Uses no layer, writes nothing, and never takes a click.',
    requires: { capabilities: ['screens', 'imageLibrary'] },
    /* On by default: it draws nothing until an image is picked, and it only
       ever reads — the switcher never learns the map is there. */
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'image-library',
    name: 'Image Library tools',
    where: 'The vendor’s Image Library and Images pages (preview)',
    description: 'Delete every image in the library, or a selection of them; upload a zip of pictures into the free slots; and set a still’s capacity from a dropdown on its card on the Images page instead of in Preconfig ▸ Images. Every write asks first, and an image a still on program or preview shows is never deleted. Run on an Aquilon C mini: an upload, Select, Delete all and a capacity change.',
    requires: { capabilities: ['imageLibrary'] },
    /* Off until it has been: it deletes library images and applies still
       capacities, both on an operator's click and after a question. */
    enabledByDefault: false,
    client: 'client.js'
  },
  {
    id: 'surfaces',
    name: 'Surfaces',
    where: 'A tab on Screens / Aux., behind ⋯ when the strip is full, and over each screen card',
    description: 'Mark out the LED elements a screen lands on and bind layers to them: a bound layer stays inside its surface however it is dragged, nudged or typed, and full screen fills the surface instead of the canvas.',
    requires: { capabilities: ['screens'] },
    /* Off until tested on a frame: it rewrites the vendor's own geometry
       writes on their way out, and writes preview by itself. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'umd',
    name: 'UMD Generator',
    where: 'A tab on Screens / Aux., behind ⋯ when the strip is full (preview)',
    description: 'Thin borders and dark name tabs drawn as one transparent PNG from where each layer is and what it shows, put on an aux’s top layer or handed to the Background Slicer for a screen — with 1, 3, 5 and 7-box layouts for an aux. Run on an Aquilon C mini, on a screen and an aux; nobody has yet looked at what a frame draws.',
    requires: { capabilities: ['screens'] },
    /* Off until it has been: it uploads into the image library and writes a
       still and an aux's layers. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'test-card',
    name: 'Test Card',
    where: 'A Test Card tab beside the switcher’s own Pattern tab, on Setup ▸ Outputs ▸ an output and on Preconfig ▸ Canvas (preview)',
    description: 'Test Card’s patterns — SMPTE and EBU bars, grids, alignment, LED tiles, greyscale, pixel checks, rulers, life-size dinosaurs and a broken wall — drawn for the switcher’s own outputs and canvases and put on a screen’s or an aux’s top layer as a still, over everything, like the built-in patterns. While a card is on it follows: change the pattern, an option or an output’s format and it is drawn again into the same library slot. Off puts back exactly what was there. Run on an Aquilon C mini, on an output and a canvas; not yet looked at on an output.',
    requires: { capabilities: ['screens', 'imageLibrary'] },
    /* Off until it has been: it uploads into the image library and writes a
       still and a destination's top layer, on program if asked. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'aux-follow',
    name: 'Aux follow',
    where: 'A tab on Screens / Aux., behind ⋯ when the strip is full',
    description: 'An aux layer that takes whatever source a screen layer has — on program, cutting when the screen’s take lands, or on program and preview, role for role. Kept by the page: with no page open, nothing follows.',
    requires: { capabilities: ['layerGroups'] },
    /* Off until tested on a frame: it writes an aux's layers by itself,
       program included. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'aoi-format',
    name: 'AoI from a custom format',
    where: 'Preconfig ▸ Canvas, under an output’s AoI',
    description: 'Give an output an AoI the size of a custom format — an LED wall over SDI, as a standard format with the wall’s pixels in its corner — top left, top centre or centred, written as the vendor’s own AoI fields write it.',
    requires: { capabilities: ['outputAoi'] },
    /* Off until tested on a frame: it writes an output's AoI, which changes
       that output on air. */
    enabledByDefault: false,
    client: 'client.js'
  },
  {
    id: 'resolume-map',
    name: 'Resolume Mapping',
    where: 'Preconfig ▸ Resolume Mapping, beneath Canvas (preview)',
    description: 'A Resolume Arena Advanced Output preset for the screens you choose: their canvases as one composition, and an Arena output per switcher output reading its own rectangle of it. Optionally name the inputs those outputs are cabled into and put them into a background set, with each plug’s EDID loaded for its output’s format. No preset from here has been opened in Arena yet.',
    requires: { capabilities: ['outputAoi', 'backgroundSets'] },
    /* Off until tested: the preset has never been opened in Arena, and the
       set writes and EDID loads have only met a simulator. */
    enabledByDefault: false,
    client: 'client.js'
  },
  {
    id: 'send-to',
    name: 'Send to',
    where: 'The … on every source card',
    description: 'Route an input to a layer or a whole group, in preview or program, without a drag.',
    requires: { capabilities: ['layerGroups'], plugins: ['layer-groups'] },
    client: 'client.js'
  },
  {
    id: 'matrix-routing',
    name: 'Matrix Routing',
    where: 'Sidebar, under PLUS, and the vendor’s input and output pages',
    description: 'Patch the frame to a Videohub, Lightware or Turtle AV router and route through it.',
    requires: { capabilities: ['matrixRouting'] },
    /* Everything it answers is where it always was. */
    routeBase: '/matrix',
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'audio-matrix',
    name: 'Audio Matrix',
    where: 'Sidebar, under PLUS',
    description: 'The frame’s audio channel matrix as a crosspoint grid: inputs and Dante onto outputs, Dante and multiviewers.',
    requires: { capabilities: ['audioMatrix'] },
    client: 'client.js'
  },
  {
    id: 'dante',
    name: 'Dante',
    where: 'Sidebar, under PLUS (preview), and a card in Settings',
    description: 'The Dante network’s routing as a crosspoint grid: find devices, read and change subscriptions, snapshots, and Dante Controller presets in and out. Never yet run against a real Dante device.',
    /* Off until it has been: it changes subscriptions on devices that belong
       to the whole audio network, not only to this switcher. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'hyperdeck',
    name: 'HyperDecks',
    where: 'Sidebar, under PLUS',
    description: 'Play, cue and record HyperDecks and decks that emulate one, such as Mitti — with rules that play a deck when it goes on air and take when its clip ends.',
    requires: { capabilities: [] },
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'triggers',
    name: 'Triggers',
    where: 'Sidebar, under PLUS (preview), and a field in the Timeline’s cue editor',
    description: 'A cue sends OSC, MIDI over TCP, Art-Net or sACN to the rest of the rig — unmute the desk, take the house lights down, fire a lighting cue — and sends it back when a HyperDeck or Mitti clip ends, after a time, or at the next cue. Never yet run against real equipment.',
    /* The cue field is the way in, and a restore's `then` moves the stack. */
    requires: { capabilities: [], plugins: ['timeline'] },
    /* Off until it has been: it sends to sound desks and lighting, which belong to other people. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'edid',
    name: 'EDID builder',
    where: 'The vendor’s EDID page: a From Formats tab, Create EDID… and Edit on each bank slot',
    description: 'Build EDIDs with EDID Editor — by hand, or one per custom format — and save them straight into the EDID bank.',
    requires: { capabilities: ['edidBank'] },
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'pitch',
    name: 'Pitch Compensation',
    where: 'Preconfig flyout',
    description: 'The H and V ratios for a screen spanning LED walls of different pitches.',
    requires: { capabilities: ['pitchCompensation'] },
    client: 'client.js'
  },
  {
    id: 'osc-input',
    name: 'OSC input',
    where: 'Settings',
    description: 'QLab, TouchOSC or a lighting desk driving the switcher over UDP, with no browser open.',
    /* `/__lpp/osc/stream`, where the listener's tail always was. The app's
       own `/__lpp/addresses` is not under it, so switching OSC input off
       leaves the Console's path to plugins' addresses alone. */
    routeBase: '/osc',
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'remote-access',
    name: 'Remote access',
    where: 'Settings',
    description: 'This app served over Tailscale (HTTPS, or the tailnet address) or ZeroTier, without binding it to the venue LAN. Joining and leaving networks only on an appliance.',
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'midi',
    name: 'MIDI Mapping',
    where: 'Sidebar, under Virtual RC400T',
    description: 'A MIDI control surface driving the switcher from this page.',
    requires: { capabilities: ['controlSurfaces'] },
    client: 'client.js'
  },
  {
    id: 'devices',
    name: 'Device host',
    where: 'Settings',
    description: 'The state of the device host — the process that holds USB panels such as the Speed Editor — and a way to restart it. Off hides the card; the host still runs.',
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'speed-editor',
    name: 'Speed Editor',
    where: 'Sidebar, under Virtual RC400T',
    description: 'A DaVinci Resolve Speed Editor, plugged into this machine, driving the switcher from an open page.',
    requires: { capabilities: ['controlSurfaces'] },
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'desk',
    name: 'Desk (control surface)',
    where: 'Sidebar, under PLUS (preview), and a window for the desk’s strip screen',
    description: 'The LivePremier Plus desk: a Mynah keypad typing into a Console line of its own, four encoders and three paged wheels on the selected layer, and a 1920 × 550 strip screen showing the line, what Enter would do, and a cell over every knob. No desk has been built; it has only met a virtual MIDI port.',
    requires: { capabilities: ['console', 'screens'], plugins: ['console'] },
    /* Off until a desk exists: TAKE takes, and nothing but a virtual port has
       pressed it. */
    enabledByDefault: false,
    client: 'client.js'
  },
  {
    id: 'pixelhue',
    name: 'Pixelhue panel',
    where: 'Settings (preview), and Pixelhue Mapping under Virtual RC400T — in PLUS on a Midra or Alta',
    description: 'A Pixelhue U5, U5 Pro or U5 mini driving the switcher. Never yet run against a console.',
    /* Nothing in `requires`: driving a console is dialect-aware and offered on
       both platforms, and so is its Mapping page. That page asks
       `controlSurfaces` itself, only to choose where it goes: under Virtual
       RC400T on a LivePremier, in PLUS on a Midra or Alta, which has no
       Virtual RC400T (`client.js`). */
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'barco-ec',
    name: 'Barco EC panel',
    where: 'Settings (preview)',
    description: 'A Barco EC-30, EC-40 or EC-50 plugged into this machine driving the switcher, with no browser open. Never yet run against a panel.',
    /* Off until it has been: it writes to a switcher, and while it holds the
       panel the Event Master Toolset cannot. Nothing in `requires`: it reads
       and writes through the dialect, as the Pixelhue panel does. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'atem-micro-panel',
    name: 'ATEM Micro Panel',
    where: 'Settings (preview)',
    description: 'A Blackmagic ATEM Micro Panel, plugged into or paired with this machine, driving the switcher the way it drives an ATEM, with no browser open. Never yet run against a panel.',
    /* Off until it has been: it writes to a switcher, and ATEM Software
       Control on the same machine would act on every press too. Nothing in
       `requires`: it reads and writes through the dialect, as the other
       consoles do. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'xkeys',
    name: 'X-keys',
    where: 'Settings (preview)',
    description: 'A P.I. Engineering X-keys keypad, stick, foot pedal or T-bar panel plugged into this machine, each key given a job on the card, driving the switcher with no browser open. Never yet run against a panel.',
    /* Off until it has been: it writes to a switcher, and Companion or
       MacroWorks holding the same panel would act on every press too.
       Nothing in `requires`: it reads and writes through the dialect, as the
       other consoles do. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'maschine',
    name: 'Maschine MK3',
    where: 'Settings (preview)',
    description: 'A Native Instruments Maschine MK3 plugged into this machine driving the switcher, with no browser open: pads for sources, group keys for screens, the touch strip as a T-bar, knobs for the layer, and its two screens saying what each does. Never yet run against a panel.',
    /* Off until it has been: it writes to a switcher, and Native
       Instruments' agent on the same machine would hear every press too.
       Nothing in `requires`: it reads and writes through the dialect, as the
       other consoles do. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'desk-control',
    name: 'Lighting desk control',
    where: 'Settings (preview)',
    description: 'A lighting desk — grandMA3, MagicQ, Titan, anything that sends Art-Net or sACN — driving the switcher as it drives a media server: memories, takes, layer sources and opacity, with GDTF fixture files to import. Never yet run against a real switcher.',
    /* Off until it has been: it listens on the network, which nothing else in
       this app does by default, and it writes to a switcher with no browser
       open. Nothing in `requires`: it writes through the dialect, as the
       consoles do. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'grandma3',
    name: 'grandMA3',
    where: 'Settings (preview)',
    description: 'A grandMA3 desk, or grandMA3 onPC with a wing, driving the switcher from its executors through its own OSC feedback, with no browser open. Never yet run against a wing.',
    /* Off until it has been: it writes to a switcher. It has no socket of its
       own — it answers `/ma3/` on OSC input's — and nothing in `requires`: a
       line's target goes through the OSC dispatcher, which spells it for
       whichever platform is there. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'screen-filter-memory',
    name: 'Remembered Screens / Aux. filter',
    where: 'The Screens / Aux. chips on Screens / Aux.',
    description: 'The screens and auxes you hide with the chips on Screens / Aux. stay hidden after the page reloads — a tab the browser put to sleep, a dropped connection, F5 — kept per switcher. ALL clears it.',
    requires: { capabilities: ['screens'] },
    /* On by default: it presses only the vendor's own page-state chips,
       which no other client sees, and never writes to the switcher. */
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'thumbnail-hold',
    name: 'Slow-link thumbnails',
    where: 'Every source thumbnail',
    description: 'A source thumbnail keeps its last picture until the next has finished arriving, instead of starting again every second, so a page on a slow link (a tablet over Remote access) still draws them. Changes nothing on a LAN.',
    /* On by default: on a LAN no load is still on its way when the next URL
       comes, so it holds nothing back, and it never talks to the switcher. */
    client: 'client.js'
  },
  {
    id: 'snapshot-relay',
    name: 'Thumbnail relay',
    where: 'Settings (preview), and every source thumbnail',
    description: 'The switcher’s source thumbnails re-encoded as JPEG and shared between pages — about a twentieth of the bytes. Run on an Aquilon C mini: its output thumbnails went out at a hundredth of the bytes.',
    /* Off until it has been: it sits in front of every thumbnail the vendor's
       own pages draw. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'mv-slicer',
    name: 'Multiviewer thumbnails',
    where: 'Settings (preview), and every source thumbnail',
    description: 'Source thumbnails cut live from the switcher’s multiviewer — a capture card, a stream, or a Midra’s own streamer — in place of the once-a-second PNGs. Never yet run against a real multiviewer.',
    /* Off until it has been: like the relay, it sits in front of every
       thumbnail the vendor's own pages draw. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'timer-image',
    name: 'Timer Image',
    where: 'Sidebar, under PLUS (preview)',
    description: 'A timer drawn as a small picture and kept on one of a screen’s Foreground Images on a Midra 4K or Alta 4K — whose own timers only reach the multiviewer — so a preset’s top layer can put it on air like a logo. The time comes from one of the switcher’s three timers, timed here from the Start, Pause and Stop it sees (the switcher publishes no running value), or from a Stagetimer.io room’s current timer. Each picture goes into an empty library slot before the old one is emptied, so the frame never blanks. Run on the Midra 4K simulator only: how fast a real Pulse turns an upload into a picture is not known, and the page times every push.',
    requires: { capabilities: ['foregroundImages'] },
    /* Off until it has been: it uploads into the image library once a
       second and repoints a Foreground Image, which may be on air. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'slide-sender',
    name: 'Slide Sender',
    where: '/__lpp/slide-sender/manifest.xml (the PowerPoint add-in: download it and sideload it)',
    description: 'Lets the Slide Sender add-in in PowerPoint read the switcher’s screen, aux and output sizes, so a deck can be made at exactly the size the switcher draws, and send a slide as a picture: into the image library, and onto a still (LivePremier) or a Foreground or Background Image (Midra 4K, Alta 4K). Never onto anything on program, and only onto a place that is empty or shows a picture it sent; a replaced picture is swapped without a blank. Serves the add-in itself: download its manifest from this app and sideload it into PowerPoint. Serves a Photoshop panel too, at /__lpp/slide-sender/photoshop.ccx. Run on the simulators only.',
    /* Off until it has been: it uploads into the image library and points
       stills and frames at what it uploaded. */
    enabledByDefault: false,
    server: 'server.js'
  },
  {
    id: 'bg-slicer',
    name: 'Background Slicer',
    where: 'Sidebar, under PLUS (preview)',
    description: 'One picture cut into pixel-exact backgrounds across screens and their outputs, put into the image library and a background set — per output on a LivePremier, per screen on a Midra 4K or Alta 4K — or each output fed live from an input, with the output map for Resolume, disguise, Pixera and the rest. Opens a PDF, or a PowerPoint or Keynote deck, too: each page as a background set of its own, or as a still at any size. Written to an Aquilon C mini once and undone; not yet looked at on an output.',
    requires: { capabilities: ['backgroundSets'] },
    /* Off until it has been: it uploads into the image library and writes
       stills, still capacities and background sets. */
    enabledByDefault: false,
    /* The server half only turns a deck into a PDF (`convert.js`). */
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'setup-file',
    name: 'Setup file',
    where: '/__lpp/config',
    description: 'Everything this app holds as one JSON file, and back: the show (cue stack, groups, names, locks, variables, pixel maps, surfaces, UMDs, Companion triggers), the router patch, and this installation (routers, HyperDecks, Triggers, Dante snapshots, settings).',
    /* Where it always was. */
    routeBase: '/config',
    server: 'server.js'
  },
  {
    id: 'arithmetic',
    name: 'Field arithmetic',
    where: 'Every numeric field in Web RCS',
    description: 'Type 1080-80 in a layer width and get 1000 — or $S1.width/2, with Variables on.',
    client: 'client.js'
  },
  {
    id: 'variables',
    name: 'Variables',
    where: 'Sidebar, under PLUS; the Console and every numeric field',
    description: '$ names for what the switcher reports — $S1.width, $IN3.rate, $S1.PGM.L2.x — and @ names of your own, usable wherever a number goes. Reads only; it never writes to the switcher.',
    /* On by default: it reads the mirror and changes no write's timing — a
       field or a Console line still goes out when the operator commits it. */
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'edid-mosaic',
    name: 'Mosaic inputs',
    where: 'Mosaic mode of the EDID editor',
    description: 'Groups inputs 2X1 or 2X2 and loads each plug with its tile EDID, so a Mac joins its outputs into one frame-synced display.',
    requires: { capabilities: ['inputGroups'] },
    client: 'client.js'
  },
  {
    id: 'edid-names',
    name: 'Plug names',
    where: 'A Plug Names tab on the vendor’s EDID page',
    description: 'Each input plug’s EDID under the input’s label, so a computer plugged into it sees “PPT MAIN” rather than AQL_HDMI, and the input’s number as its serial, so two plugs are two displays. The rest of the EDID stays as it is. Run on an Aquilon C mini, with no computer plugged in to see the name.',
    requires: { capabilities: ['plugEdid'], plugins: ['edid'] },
    /* Off until tested on a frame: each write is a hot-plug for whatever is
       connected to that input. The tab lives on the EDID builder's strip. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  },
  {
    id: 'experimental',
    name: 'Experimental features',
    where: 'Preconfig ▸ LivePremier Plus, a card saying what it shows',
    description: 'Shows what the switcher accepts but no real frame has been seen to do yet, to try on a simulator or a spare box. Off unless you are testing.',
    /* The gate. A built-in marked `experimental` requires this plugin, so it
       reads "needs Experimental features" until this is on, and the Plugins
       card does not list it at all meanwhile. A corner of another plugin asks
       for this one's `experimental` service instead. */
    enabledByDefault: false,
    client: 'client.js'
  },
  {
    id: 'aux-backgrounds',
    name: 'Aux backgrounds',
    experimental: true,
    where: 'Preconfig ▸ Backgrounds, under the screens (experimental)',
    description: 'A still or a live input on an aux’s background, in preview or program. The switcher takes it and reports it; no frame has been seen to draw it yet.',
    requires: { capabilities: ['screens', 'imageLibrary'], plugins: ['experimental'] },
    /* Off until a frame has shown what an aux's background does. */
    enabledByDefault: false,
    client: 'client.js'
  },
  {
    id: 'transitions',
    name: 'Transitions',
    experimental: true,
    where: 'A tab on Screens / Aux., behind ⋯ when the strip is full (experimental)',
    description: 'Every layer’s opening and closing effect and its timing in seconds of the take, the same effect on several layers at once, kept styles, and moves the switcher does not have: a wipe across the whole screen, a cascade, a dip through the background. The switcher takes and reports all of it; no frame has been seen to show it yet.',
    requires: { capabilities: ['layerProperties'], plugins: ['experimental'] },
    /* Off until a frame has shown what the windows and the moves do. */
    enabledByDefault: false,
    server: 'server.js',
    client: 'client.js'
  }
].map((p) => withDefaults(p));

/**
 * A manifest with every optional field filled in, so nothing downstream has to
 * guard against a missing `requires` or an absent default. Used for the
 * built-ins above and, later, for a user plugin's `plugin.json`.
 */
export function withDefaults(p) {
  return {
    apiVersion: API_VERSION,
    builtIn: true,
    enabledByDefault: true,
    ...p,
    /* A plugin with a server or page half of its own is loaded through the
       plugin hosts. Every built-in has one now. */
    hosted: Boolean(p.server || p.client),
    requires: { capabilities: [], plugins: [], ...(p.requires || {}) }
  };
}

/** The path a plugin's routes sit under, below `/__lpp`: its id, unless it says otherwise. */
export const routeBase = (manifest) => manifest.routeBase || `/${manifest.id}`;

/** What a plugin id may look like: the same rule as an npm package name, minus scopes. */
export const PLUGIN_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/**
 * Coerce the stored `plugins` setting into `{ [id]: { enabled?, settings? } }`.
 *
 * Unknown ids are KEPT, not dropped. An entry for a user plugin that is not
 * installed right now — a folder moved, a disk not mounted — must survive a
 * settings save, or reinstalling it silently resets it to off. Anything that is
 * not a boolean is dropped, so a hand-edited file cannot enable something by
 * accident with `"enabled": "no"`.
 *
 * A plugin's own `settings` are kept as an object and nothing more here: the
 * plugin's schema is what knows what is allowed in them, and `core/settings.js`
 * applies it where the plugin is installed. Where it is not, they are carried
 * untouched for the same reason the switch is.
 */
export function normalisePlugins(raw) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const [id, entry] of Object.entries(raw)) {
    if (!PLUGIN_ID.test(id) || !isPlainObject(entry)) continue;
    const kept = {};
    if (typeof entry.enabled === 'boolean') kept.enabled = entry.enabled;
    if (isPlainObject(entry.settings)) kept.settings = entry.settings;
    if (Object.keys(kept).length) out[id] = kept;
  }
  return out;
}

/**
 * The switch-and-dependency questions, over one set of manifests.
 *
 * The page and the settings card ask them of the built-ins, through the
 * functions exported below. The server's plugin host asks them of whatever it
 * actually loaded — which will include plugins nobody shipped — so it builds
 * its own registry rather than consulting a table that has never heard of them.
 */
export function createRegistry(manifests) {
  const byId = new Map(manifests.map((p) => [p.id, p]));
  const manifestOf = (id) => byId.get(id) || null;

  /**
   * Whether a plugin is switched on, before its dependencies are considered.
   * A plugin nobody has touched takes its manifest's default.
   */
  function isSwitchedOn(plugins, id) {
    const entry = plugins && plugins[id];
    if (entry && typeof entry.enabled === 'boolean') return entry.enabled;
    const manifest = manifestOf(id);
    return manifest ? manifest.enabledByDefault : false;
  }

  /**
   * Whether a plugin is on, all things considered, and if not, why.
   *
   * `can` answers platform capabilities; leave it out and capabilities are not
   * checked (the server gates on the switch and the dependencies alone — the
   * device store it would need to answer capabilities lives in the page).
   * When that is the reason, `capability` names the one that is missing, so
   * the settings page can say why in the capability's own words
   * (`core/platform.js`'s `whyNot`) rather than only that it is not here.
   *
   * @returns {{on: boolean, reason: string|null, capability?: string}}
   */
  function status(plugins, id, can = null, seen = new Set()) {
    const manifest = manifestOf(id);
    if (!manifest) return { on: false, reason: 'not installed' };
    if (!isSwitchedOn(plugins, id)) return { on: false, reason: 'switched off' };
    if (can) {
      const missing = manifest.requires.capabilities.find((cap) => !can(cap));
      if (missing) return { on: false, reason: 'not on this switcher', capability: missing };
    }
    /* A cycle would be a mistake in a manifest; treat it as "off" rather than
       recursing until the stack gives out. */
    if (seen.has(id)) return { on: false, reason: 'depends on itself' };
    seen.add(id);
    for (const dep of manifest.requires.plugins) {
      if (!status(plugins, dep, can, seen).on) {
        return { on: false, reason: `needs ${manifestOf(dep)?.name || dep}` };
      }
    }
    return { on: true, reason: null };
  }

  return {
    manifestOf,
    isSwitchedOn,
    status,
    /** Shorthand for the common question. */
    isEnabled: (plugins, id, can = null) => status(plugins, id, can).on
  };
}

const builtins = createRegistry(BUILTINS);

/** The manifest for a built-in plugin id, or null. */
export const manifestOf = builtins.manifestOf;
export const isSwitchedOn = builtins.isSwitchedOn;
export const status = builtins.status;
export const isEnabled = builtins.isEnabled;

/**
 * What a route answers for a plugin that is not on, from `status`'s reason.
 * Its own switch may be on and something it needs off — Timecode with Timeline
 * switched off — and "switched off" would send somebody to a switch that is
 * already on.
 */
export function offError(id, reason) {
  return reason && reason !== 'switched off'
    ? `the ${id} plugin is switched on, but it ${reason}`
    : `the ${id} plugin is switched off`;
}

/**
 * Which plugin owns an `/__lpp/…` route, or null for the core's own.
 *
 * Longest prefix first, so `/timecode/stream` is timecode's and not a
 * shorter match's. Kept here rather than in the proxy so that the table of
 * what a plugin owns lives in one place. A hosted plugin's base comes off its
 * manifest rather than being written here a second time.
 */
const ROUTES = [
  ...BUILTINS.filter((p) => p.hosted).map((p) => [routeBase(p), p.id])
].sort((a, b) => b[0].length - a[0].length);

export function routeOwner(rest) {
  for (const [prefix, id] of ROUTES) {
    if (rest === prefix || rest.startsWith(prefix + '/')) return id;
  }
  return null;
}

/* ------------------------------------------------------------- user plugins */

/**
 * The first path segments under `/__lpp` that are the app's own. A plugin's
 * routes live at `/__lpp/<id>`, so a plugin called `settings` would sit on top
 * of the settings route — and the settings route is how a broken plugin gets
 * switched off. Every built-in's id and route base is reserved too.
 */
const CORE_SEGMENTS = [
  'addresses', 'awj', 'config', 'console', 'demo', 'device', 'groups', 'layer-names', 'matrix',
  'memory', 'memories', 'osc', 'plugins', 'properties', 'settings', 'src', 'stack',
  'status', 'timecode', 'timeline'
];
export const RESERVED_IDS = new Set([
  ...CORE_SEGMENTS,
  ...BUILTINS.map((p) => p.id),
  ...BUILTINS.map((p) => routeBase(p).slice(1).split('/')[0])
]);

/** A path inside a plugin's folder: relative, forward slashes, no way out. */
const insideFolder = (p) => typeof p === 'string' && /^[A-Za-z0-9._-][A-Za-z0-9._/-]*$/.test(p)
  && !p.split('/').some((seg) => seg === '..' || seg === '');

/**
 * Check a user plugin's `plugin.json` and turn it into a manifest.
 *
 * Refused rather than repaired, unlike a settings file: a manifest is written
 * by the plugin's author once, and a plugin whose manifest is wrong should say
 * so plainly on the settings page rather than load half-understood. The folder
 * name must be the id, so what is on disk and what is on the page cannot
 * disagree about which plugin is which.
 *
 * Whatever the file says, a user plugin is **off until switched on**
 * (`enabledByDefault` is forced false) and **not built in**, and it may not
 * move its routes off `/__lpp/<id>` or lift settings from the top level — both
 * of those exist for built-ins' history, and nothing else has any.
 *
 * @returns {{manifest: object} | {error: string}}
 */
export function validateManifest(raw, folder) {
  if (!isPlainObject(raw)) return { error: 'plugin.json is not a JSON object' };
  const { id, name, version, apiVersion, description = '', where = '', server, client } = raw;

  if (typeof id !== 'string' || !PLUGIN_ID.test(id)) return { error: 'its id must be lower-case letters, digits and dashes' };
  if (id !== folder) return { error: `its id is "${id}" but its folder is "${folder}" — they must match` };
  if (RESERVED_IDS.has(id)) return { error: `"${id}" is taken by this app or one of its built-in plugins` };
  if (typeof name !== 'string' || !name.trim()) return { error: 'it has no name' };
  if (typeof version !== 'string' || !version.trim()) return { error: 'it has no version' };
  if (!Number.isInteger(apiVersion) || apiVersion < 1) return { error: 'its apiVersion must be a whole number, 1 or more' };
  if (typeof description !== 'string' || typeof where !== 'string') return { error: 'its description and where must be text' };
  if (server === undefined && client === undefined) return { error: 'it names neither a server nor a client file' };
  for (const [key, file] of [['server', server], ['client', client]]) {
    if (file !== undefined && !insideFolder(file)) return { error: `its ${key} file must be a path inside its own folder` };
  }

  const requires = raw.requires === undefined ? {} : raw.requires;
  if (!isPlainObject(requires)) return { error: 'its requires must be an object' };
  const list = (v) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string'));
  if (!list(requires.capabilities) || !list(requires.plugins)) {
    return { error: 'requires.capabilities and requires.plugins must be lists of names' };
  }

  return {
    manifest: withDefaults({
      id,
      name: name.trim(),
      version: version.trim(),
      apiVersion,
      description,
      where,
      ...(server !== undefined ? { server } : {}),
      ...(client !== undefined ? { client } : {}),
      requires: { capabilities: requires.capabilities || [], plugins: requires.plugins || [] },
      builtIn: false,
      enabledByDefault: false
    })
  };
}
