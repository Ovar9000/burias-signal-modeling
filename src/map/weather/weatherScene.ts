import type * as maplibregl from 'maplibre-gl';
import type { QualityProfile } from '../../perf/quality';
import type { OceanMode } from '../oceanWater';
import type { ThreeTowerLayer } from '../ThreeTowerLayer';
import { CloudDeck } from './cloudDeck';
import { RainOverlay } from './rainOverlay';
import type { WeatherLook } from './weatherLook';

export interface WeatherView {
  look: WeatherLook;
  profile: QualityProfile;
  oceanMode: OceanMode;
  /** The map behind the rain is bright, so draw the rain dark. */
  brightMap: boolean;
  /** Keep the view clear for now, as while placing a tower exactly. */
  hidden: boolean;
}

/** Everything that shows the weather on the map. Downloaded only once somebody picks bad weather. */
export class WeatherScene {
  private readonly rain: RainOverlay | null;
  private clouds: CloudDeck | null = null;
  private layer: ThreeTowerLayer | null = null;

  constructor(map: maplibregl.Map) {
    // Rain that stands still says nothing, so people who asked for less movement only get sky and clouds
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.rain = still ? null : new RainOverlay(map);
  }

  set(layer: ThreeTowerLayer | null, { look, profile, oceanMode, brightMap, hidden }: WeatherView): void {
    this.rain?.set(look, profile, brightMap, hidden);
    if (this.layer !== layer) {
      this.clouds = null; // went away together with the old layer
      this.layer = layer;
    }
    if (!layer) return;
    if (profile.clouds !== 'none' && !this.clouds && look.clouds > 0) {
      this.clouds = layer.addClouds((toLocal, noise) => new CloudDeck(toLocal, noise, profile.clouds === 'fine'));
    }
    if (this.clouds) {
      this.clouds.set(look, oceanMode);
      layer.showClouds(!hidden && profile.clouds !== 'none');
    }
    layer.setSeaRoughness(look.sea);
  }

  destroy(): void {
    this.rain?.destroy();
    this.layer?.setSeaRoughness(0);
    this.layer?.showClouds(false);
    this.layer = null;
    this.clouds = null;
  }
}
