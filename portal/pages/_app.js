import { createElement } from 'react';
import '../dist/portal.css';

export default function App({ Component, pageProps }) {
  return createElement(Component, pageProps);
}
