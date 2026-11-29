import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'app.panorama360.camera',
  appName: 'Панорама 360',
  webDir: 'dist',
  android: {
    backgroundColor: '#0a0c11',
  },
  plugins: {
    SystemBars: {
      // светлые значки в статус-баре поверх тёмного интерфейса
      style: 'DARK',
      insetsHandling: 'css',
      initialViewportFitValueHint: 'cover',
    },
  },
};

export default config;
