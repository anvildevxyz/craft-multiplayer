// The extension API for field types of other plugins (window.CraftMultiplayer.fields).
//
// A field whose control keeps its value in Craft's form (the UiRenderer) syncs without any code: the
// form binding sends its value, and the last change of each part wins. Two calls change that:
//
//   fields.text('myplugin:code')       The control edits one string: merge it character by character,
//                                      as the Title and Plain Text fields do.
//   fields.own('myplugin:map', binder) The control has its own editor (as CKEditor has): the form
//                                      binding leaves it alone, and binder.bind(api) connects the
//                                      editor to a Yjs type of the room. See docs/extending.md, "Field types
//                                      of other plugins".

const textComponents = new Set();
const ownBinders = new Map();
const listeners = new Set();
const changed = () => listeners.forEach((fn) => fn());

export const fieldRegistry = {
    /** Merges the string value of a control component character by character. */
    text(component) {
        textComponents.add(String(component));
        changed();
    },
    /**
     * Binds the controls of a component with the plugin's own code. binder.bind(api) runs for each
     * control of the component in the room and returns a cleanup function (or nothing).
     */
    own(component, binder) {
        if (typeof binder?.bind !== 'function') throw new TypeError('[multiplayer] fields.own() needs a binder with a bind(api) function.');
        ownBinders.set(String(component), binder);
        changed();
    },
};

export const isTextComponent = (component) => textComponents.has(component);
export const ownBinderOf = (component) => ownBinders.get(component);

/** Runs fn after each registration, so that a page that is open picks it up (cp.js scans again). */
export const onRegistryChange = (fn) => listeners.add(fn);
