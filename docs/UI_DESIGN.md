# LandGuard interface design

## Direction

LandGuard is a parcel research workspace for Tamil Nadu. The first screen introduces the scope and puts the District, Taluk, Village and Survey Number search directly in view. The illustration is an original, schematic parcel drawing and does not represent an official boundary. Search examples are labeled as examples without asserting title or litigation outcomes.

The interface uses a pale green background, white surfaces, dark green text and a restrained green action color. A serif heading gives the introduction an archival character. Controls and reports retain readable sans-serif type. Risk colors remain available for actual report states. The dark theme and Tamil controls remain available.

## References from UI Websites.txt

| References | Application |
| --- | --- |
| [shadcn/ui](https://ui.shadcn.com/docs/forms), [Untitled UI](https://www.untitledui.com/react/application-ui), [Align UI](https://www.alignui.com/), [coss UI](https://coss.com/ui) | Reference patterns for labeled inputs, clear actions, cards and application layouts. The implementation uses the existing HTML and CSS. |
| [Lucide](https://lucide.dev/guide/), [Phosphor](https://phosphoricons.com/), [Heroicons](https://heroicons.com/) | Consistent outline icon vocabulary for navigation and form controls. Existing inline icons are retained. |
| [Motion](https://motion.dev/docs/react-accessibility), [Motion Primitives](https://motion-primitives.com/), [React Bits](https://reactbits.dev/), [Anime.js](https://animejs.com/) | Motion references for restrained interaction feedback. The interface uses CSS transitions and respects reduced-motion preferences. |
| [Refero Styles](https://styles.refero.design/), [Dribbble](https://dribbble.com/), [Awwwards](https://www.awwwards.com/) | Visual inspiration for hierarchy and composition. Dense operational screens prioritize legibility. |
| [Google Fonts](https://fonts.google.com/), [Fontshare](https://www.fontshare.com/) | Typography references. The project keeps Geist for controls and a system serif for the introduction. |
| [MUI](https://mui.com/material-ui/), [Ant Design](https://ant.design/), [Mantine](https://ui.mantine.dev/), [React Aria](https://react-aria.adobe.com/) | Alternative application patterns for forms and accessibility. The existing native controls remain in use. |

Decorative 3D scenes, particle effects and animated backgrounds were omitted to keep parcel search and report reading quick. The design does not require a framework migration or a new runtime dependency.
