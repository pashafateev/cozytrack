import { registerGlobals } from "@livekit/react-native";
import { registerRootComponent } from "expo";
import { AppRegistry } from "react-native";
import App from "./src/App";

registerGlobals();
// Does nothing itself: while it is active, JavaScript timers keep running in the
// background. The native module starts it on joining a room and ends it on leaving.
AppRegistry.registerHeadlessTask("CozytrackRoom", () => () => new Promise<void>(() => {}));
registerRootComponent(App);
