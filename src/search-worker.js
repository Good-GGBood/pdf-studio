import { findOffsets } from './document-search.js';

// User-entered expressions run off the UI thread so a slow match is cancellable.
self.onmessage = ({ data:{ text, re, limit } }) => {
  self.postMessage(findOffsets(text, re, limit));
};
