// Example authoring fragment: place inside your existing Fourier project's Timeline.
// Search and review rights BEFORE rendering; copy the chosen static file to assets/.
import {Image} from '@fourier-video/sdk/project';
import {fourierImageProps} from './client';
import type {MemeResult} from './client';
export function MemeOverlay({chosen}: {chosen: MemeResult}) {
  return <Image {...fourierImageProps(chosen, 'assets/memes/reviewed-sticker.png')} />;
}
