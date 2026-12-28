import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type VaultSyncPlugin from "./main";

export interface Settings {
  serverUrl: string;
  token: string;
  /** Seconds between background syncs while Obsidian is open. */
  intervalSec: number;
  /** Seconds to wait after an edit before syncing it. */
  debounceSec: number;
  /** Sync the settings folder (themes, plugins, hotkeys). */
  syncConfigDir: boolean;
  /** Also sync other plugins' data.json, which may hold their tokens. */
  syncPluginSettings: boolean;
  /** Extra paths to leave out, one glob per line. */
  extraIgnore: string;
}

export const DEFAULT_SETTINGS: Settings = {
  serverUrl: "",
  token: "",
  intervalSec: 60,
  debounceSec: 5,
  syncConfigDir: true,
  syncPluginSettings: false,
  extraIgnore: "",
};

export class SettingsTab extends PluginSettingTab {
  constructor(
    app: App,
    private plugin: VaultSyncPlugin,
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();

    const status = new Setting(containerEl).setName("Status");
    void this.plugin.describe().then((d) => status.setDesc(d));

    new Setting(containerEl)
      .setName("Server URL")
      .setDesc("Your vaultd address, e.g. https://vault.example.com. Use HTTPS so large attachments can stream.")
      .addText((t) =>
        t
          .setPlaceholder("https://vault.example.com")
          .setValue(s.serverUrl)
          .onChange(async (v) => {
            s.serverUrl = v.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Device token")
      .setDesc("From `vaultctl device add <name>` on the server.")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setValue(s.token).onChange(async (v) => {
          s.token = v.trim();
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl).setName("Check connection").addButton((b) =>
      b.setButtonText("Check").onClick(async () => {
        try {
          const h = await this.plugin.hello();
          new Notice(`Vault Sync: connected as ${h.device} (server ${h.server_version}).`);
        } catch (e) {
          new Notice(`Vault Sync: ${(e as Error).message}`);
        }
      }),
    );

    new Setting(containerEl)
      .setName("Sync every (seconds)")
      .setDesc("While Obsidian is open. It also syncs on open, when you come back to the app and a few seconds after edits.")
      .addText((t) =>
        t.setValue(String(s.intervalSec)).onChange(async (v) => {
          const n = Number(v);
          if (Number.isFinite(n) && n >= 10) {
            s.intervalSec = n;
            await this.plugin.saveSettings();
          }
        }),
      );

    new Setting(containerEl)
      .setName("Sync the settings folder")
      .setDesc("Themes, plugin files, hotkeys and app settings. Window layout and which plugins are turned on are never synced.")
      .addToggle((t) =>
        t.setValue(s.syncConfigDir).onChange(async (v) => {
          s.syncConfigDir = v;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Sync other plugins' settings")
      .setDesc(
        "Each plugin's data.json. Off by default because plugins keep tokens and passwords there, and everything synced " +
          "stays in the server's history and its GitHub mirror. BRAT's settings are never synced.",
      )
      .addToggle((t) =>
        t.setValue(s.syncPluginSettings).onChange(async (v) => {
          s.syncPluginSettings = v;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Leave out")
      .setDesc("One pattern per line. `*` within a folder, `**` across folders, `Folder/` for a whole folder.")
      .addTextArea((t) =>
        t.setValue(s.extraIgnore).onChange(async (v) => {
          s.extraIgnore = v;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Start over")
      .setDesc(
        "Forget what this device has synced. The next sync compares every file with the server: identical files are kept, " +
          "different ones are sent up and kept as conflicts (markers in notes, copies for other files). Nothing is deleted.",
      )
      .addButton((b) =>
        b.setButtonText("Start over").onClick(async () => {
          await this.plugin.resetSyncState();
          new Notice("Vault Sync: starting over on the next sync.");
        }),
      );
  }
}
