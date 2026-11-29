'use strict';

async function timesheetPhotoViews(bytes, retry) {
  const sharp = require('sharp');
  const input = await sharp(bytes, { limitInputPixels: 25_000_000 })
    .autoOrient().resize({ width: 2200, height: 2200, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 93 }).toBuffer({ resolveWithObject: true });
  if (!retry || input.info.height <= input.info.width) return [input.data];
  const rotations = await Promise.all([90, 270].map(angle => sharp(input.data).rotate(angle).jpeg({ quality: 93 }).toBuffer()));
  return [input.data, ...rotations];
}

module.exports = { timesheetPhotoViews };
