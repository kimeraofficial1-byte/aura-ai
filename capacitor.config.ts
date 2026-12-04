import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.auraai.wellness",
  appName: "AURA AI",
  webDir: "dist",
  backgroundColor: "#07111f",
  server: {
    androidScheme: "https",
    cleartext: false,
  },
  android: {
    allowMixedContent: false,
    backgroundColor: "#07111f",
  },
};

export default config;
