import { LandingPage } from '../components/LandingPage';
import { landingSample } from '../lib/demos';

export default function HomePage() {
  return <LandingPage sample={landingSample()} />;
}
