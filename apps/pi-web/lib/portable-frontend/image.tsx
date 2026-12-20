import type { ComponentProps } from "react";

type PortableImageProps = ComponentProps<"img"> & { unoptimized?: boolean; priority?: boolean; fill?: boolean };

export default function Image(imageProps: PortableImageProps) {
	const props = { ...imageProps };
	delete props.unoptimized;
	delete props.priority;
	delete props.fill;
	// Portable frontends run outside this app's module graph and need the browser image primitive.
	// eslint-disable-next-line @next/next/no-img-element
	return <img {...props} alt={props.alt ?? ""} />;
}
