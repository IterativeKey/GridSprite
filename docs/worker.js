"use strict";
importScripts("pipeline.js");
onmessage = ({ data: { image, opts } }) => {
  try {
    postMessage({
      result: opts.candidates
        ? GridSprite.gridCandidates(image, opts.minScale, opts.maxScale)
        : GridSprite.analyzeImage(image, opts),
    });
  } catch (e) {
    postMessage({ error: e.message });
  }
};
