// Mock of @opencode/plugin/gui for the headless GUI-harness test: captures
// everything the plugin part registers with the host.
export const Plugin = { define: (part) => part };
export const Command = "command";
export const MenuItem = "menuitem";
export const Panel = "panel";