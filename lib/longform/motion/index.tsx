/** Remotion's entry point (bundled by lib/longform/build.ts, never by Next). */
import { Composition, continueRender, delayRender, registerRoot, staticFile } from "remotion";
import { FPS } from "../fps";
import { sizeOf, type MotionProps } from "./props";
import { Video } from "./video";

const FONTS = { Geist: "geist.woff", Inter: "inter.woff", Mono: "mono.woff" };
const wait = delayRender("fonts");
void Promise.all(
  Object.entries(FONTS).map(async ([name, file]) => {
    document.fonts.add(await new FontFace(name, `url(${staticFile(file)})`).load());
  }),
).then(() => continueRender(wait));

registerRoot(() => (
  <Composition
    id="longform"
    component={Video}
    fps={FPS}
    width={1920}
    height={1080}
    durationInFrames={1}
    defaultProps={{ tall: false, total: 1 } as MotionProps}
    calculateMetadata={({ props }) => ({ ...sizeOf(props), durationInFrames: props.total })}
  />
));
