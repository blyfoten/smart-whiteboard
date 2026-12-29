// src/fabric-defaults.js — keep Fabric 7 behaving the way this app is written.
// Imported first, before any Fabric object is created.
//
// Fabric 7 counts left/top from an object's centre unless told otherwise. All
// geometry here, and every saved board, counts from the top-left corner.
import { BaseFabricObject, Canvas } from 'fabric';

BaseFabricObject.ownDefaults.originX = 'left';
BaseFabricObject.ownDefaults.originY = 'top';

Object.assign(Canvas.ownDefaults, {
  // Right and middle clicks are the browser's (menu, scroll), not drawing.
  fireRightClick: false,
  fireMiddleClick: false,
  stopContextMenu: false,
  // What is selected shows on top for as long as it is selected.
  preserveObjectStacking: false,
});
