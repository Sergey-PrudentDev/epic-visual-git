// Mock of @opencode/plugin/rpc for headless tests: Rpc.define is identity.
export const Rpc = { define: (contract) => contract };