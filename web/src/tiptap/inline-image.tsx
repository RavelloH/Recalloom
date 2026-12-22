import {Node,mergeAttributes} from '@tiptap/core';
import {safeFigureImageSrc} from '../figure-syntax';

/** An image sharing its block with text; standalone images are the block `image` figure. */
export const InlineImage=Node.create({
 name:'inlineImage',
 group:'inline',
 inline:true,
 atom:true,
 draggable:true,
 addAttributes(){return {src:{default:''},alt:{default:''},title:{default:null}};},
 parseHTML(){return [{tag:'img[data-rk-inline-image]',priority:60}];},
 renderHTML({HTMLAttributes}){
  const {src,...attrs}=HTMLAttributes;
  return ['img',mergeAttributes(attrs,{'data-rk-inline-image':'',loading:'lazy',referrerpolicy:'no-referrer'},
   safeFigureImageSrc(String(src??''))?{src}:{})];
 }
});
