export interface AgentFleetDesktopBridge {
  isDesktop: boolean;
  pickDirectory: () => Promise<string | null>;
  notify: (title: string, body?: string) => Promise<void>;
  openExternal: (url: string) => Promise<void>;
  getAppVersion: () => Promise<string>;
}

declare global {
  interface Window {
    agentFleetDesktop?: AgentFleetDesktopBridge;
  }
}

export {};
