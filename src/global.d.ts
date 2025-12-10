export {};

declare global {
  interface Window {
    __saasbaseElementsLoaded?: boolean;
    __saasbaseCoreSdk?: any;
  }
}
