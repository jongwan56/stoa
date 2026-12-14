/**
 * A view style that a module hands on to a component without reading it: a style object, an
 * array of styles, or nothing. It stands in for React Native's `StyleProp<ViewStyle>`, which
 * accepts it, so the module needs no React Native types.
 */
export type ViewStyleValue = object | false | null | undefined;
