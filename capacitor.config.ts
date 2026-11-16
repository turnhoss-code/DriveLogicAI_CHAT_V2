import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.DriveLogicAI_chat',
  appName: 'DriveLogic AI',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
    allowNavigation: [
      'drivelogicai-chat-v2-git-382453078467.northamerica-south1.run.app',
      'drivelogicaiapp.com',
      '*.paypal.com'
    ]
  }
};

export default config;
