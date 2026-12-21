'use strict';
const { AppError } = require('./errors');

// Fallback routes which passed an image probe when no model capability profile is attached.
const verified = new Set(['auto', 'deepseek-v4-pro', 'deepseek-flash']);
function acceptsImages(id, route = null) {
  if (route?.capabilities && typeof route.capabilities.vision === 'boolean') {
    return route.capabilities.vision;
  }
  return verified.has(String(id || '').toLowerCase());
}
const MiB = 1024 * 1024;
function invalid(message, status = 400) {
  throw new AppError(status, 'invalid_image', message, 'invalid_request_error');
}

function decode(part) {
  let url = part.type === 'image_url' ? part.image_url?.url : part.image_url;
  if (part.type === 'image' && part.source?.type === 'base64') {
    url = 'data:' + part.source.media_type + ';base64,' + part.source.data;
  }
  const match = typeof url === 'string' && /^data:image\/(png|jpe?g|webp);base64,/i.exec(url);
  if (!match) invalid('Use an inline base64 PNG, JPEG or WebP image. URLs and file paths are disabled.');
  const rawType = match[1].toLowerCase();
  const type = rawType === 'jpg' ? 'jpeg' : rawType;
  const rawData = url.slice(match[0].length).replace(/\s+/g, '');
  if (!rawData || !/^[A-Za-z0-9+/]+={0,2}$/.test(rawData)) invalid('Invalid image encoding.');
  const padded = rawData.length % 4 === 0 ? rawData : rawData + '='.repeat((4 - (rawData.length % 4)) % 4);
  if (padded.length > 4 * Math.ceil(5 * MiB / 3)) invalid('Image exceeds 5 MiB.', 413);
  const bytes = Buffer.from(padded, 'base64');
  if (bytes.length > 5 * MiB) invalid('Image exceeds 5 MiB.', 413);
  const canonical = bytes.toString('base64');
  if (bytes.length < 16 || canonical !== padded) invalid('Invalid image encoding.');
  const format = bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')) ? 'png'
    : bytes.readUInt16BE() === 0xffd8 && bytes[2] === 0xff ? 'jpeg'
    : bytes.toString('latin1',0,4) === 'RIFF' && bytes.toString('latin1',8,12) === 'WEBP' ? 'webp' : null;
  if (type !== format) invalid('Image signature does not match media type.');
  return {size:bytes.length, block:{type:'image',source:{type:'base64',media_type:'image/'+type,data:canonical}}};
}

function splitImages(input, model, route = null) {
  const images = [];
  let total = 0;
  const messages = input.map(message => {
    if (!Array.isArray(message.content)) return message;
    const content = message.content.map(part => {
      if (['text','input_text','output_text'].includes(part?.type)) return part;
      if (!['image_url','input_image','image'].includes(part?.type)) invalid('Unsupported input block.');
      if (!['user','tool'].includes(message.role)) invalid('Images require a user or tool message.');
      if (!acceptsImages(model, route)) invalid('Image input is not supported or not verified for this model.');
      if (images.length >= 4) invalid('Up to four images per request.',413);
      const {size,block} = decode(part);
      total += size;
      if (total > 12 * MiB) invalid('Combined images exceed 12 MiB.',413);
      images.push(block);
      return {type:'text',text:'[Attached image '+images.length+']'};
    });
    return {...message,content};
  });
  return {messages,images};
}

function imageInput(prompt,images) {
  const content = [...images,{type:'text',text:'Image numbers follow attachment order, starting at 1.\n'+prompt}];
  return JSON.stringify({type:'user',message:{role:'user',content}})+'\n';
}
module.exports = {acceptsImages,splitImages,imageInput};
