import { LandingPage } from '../components/LandingPage';
import { demos } from '../lib/demos';

export default function HomePage() {
  return <LandingPage sampleXdr={demos[0]} />;
}
