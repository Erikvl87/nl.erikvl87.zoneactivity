import { ExtendedHomeyAPIV3Local, ExtendedZone } from "homey-api";
import ZonesDb from "../lib/ZonesDb.mjs";

/**
 * The capabilities that make a device count toward zone activity. Homey reports an active device in
 * `activeOrigins` as `homey:device:<id>:<capability>`; these are the ones seen there.
 */
const ZONE_ACTIVITY_CAPABILITIES = ['alarm_motion', 'alarm_contact', 'alarm_presence'];

/**
 * Determine whether a zone is active while leaving some of the zones below it out.
 *
 * Zone activity is inherited upward: a zone is active whenever any zone below it is active. The zone
 * itself and every zone on the path down to an ignored zone may therefore only be active because of
 * the ignored zone, so their state can not be used. Every other branch below the zone is read as a
 * whole, because its state does not depend on the ignored zones. Devices placed directly in the zone or
 * in a zone on the path are read one by one, from the capabilities Homey uses for zone activity.
 *
 * `since` is when the result started to hold: for active, when the remaining zone or device that has
 * been active the longest became active; for inactive, when the last of them became inactive.
 */
export default async function getZoneActivityIgnoringZones(zone: ExtendedZone, ignoredZoneIds: string[], homeyApi: ExtendedHomeyAPIV3Local, zonesDb: ZonesDb): Promise<{ active: boolean, since: Date, remainingZones: ExtendedZone[], remainingDeviceCount: number }> {
	const pathZoneIds = new Set<string>([zone.id]);
	const ignoredIds = new Set<string>();
	const descendants = await zonesDb.getAllChildren(zone.id);

	for (const ignoredZoneId of ignoredZoneIds) {
		const ignoredZone = await zonesDb.getZone(ignoredZoneId);
		if (ignoredZone == null)
			throw new Error(`Zone with id '${ignoredZoneId}' not found.`);

		// Only use which zones are parents, not their order: handleZoneAutocomplete reverses the cached array in place.
		const parentIds = new Set((await zonesDb.getAllParents(ignoredZone.id)).map(parent => parent.id));
		if (!parentIds.has(zone.id))
			throw new Error(`Zone '${ignoredZone.name}' is not inside zone '${zone.name}'.`);

		descendants.filter(descendant => parentIds.has(descendant.id)).forEach(descendant => pathZoneIds.add(descendant.id));
		ignoredIds.add(ignoredZone.id);
		(await zonesDb.getAllChildren(ignoredZone.id)).forEach(child => ignoredIds.add(child.id));
	}

	const remainingZoneIds: string[] = [];
	for (const pathZoneId of pathZoneIds) {
		const children = await zonesDb.getDirectChildren(pathZoneId);
		children
			.filter(child => !pathZoneIds.has(child.id) && !ignoredIds.has(child.id))
			.forEach(child => remainingZoneIds.push(child.id));
	}

	// Fetch the states directly from the API, for the same reason as the workaround in ConditionCardZoneActiveForMinutes.
	const zones = await homeyApi.zones.getZones();
	const remainingZones = remainingZoneIds.map(id => {
		if (zones[id] == null)
			throw new Error(`Zone with id '${id}' not found.`);
		return zones[id];
	});

	// Devices directly in a zone on the path count toward its activity, unless zone activity is turned off for them.
	// The cached devices do not keep capability timestamps up to date, so fetch those few devices again.
	const cachedDevices = Object.values(await homeyApi.devices.getDevices()).filter(device =>
		pathZoneIds.has(device.zone) && (device.settings as { zone_activity_disabled?: boolean } | undefined)?.zone_activity_disabled === false);
	const devices = await Promise.all(cachedDevices.map(device => homeyApi.devices.getDevice({ id: device.id, $cache: false } as { id: string })));
	const capabilityLastUpdated = (device: { capabilitiesObj?: object }, capabilityId: string): number | null => {
		const capabilities = device.capabilitiesObj as Record<string, { lastUpdated?: string | null } | undefined>;
		const lastUpdated = capabilities?.[capabilityId]?.lastUpdated;
		return lastUpdated == null ? null : new Date(lastUpdated).getTime();
	};

	// Which devices are active right now is read from Homey's own `activeOrigins` of the path zones.
	const devicesById = new Map(devices.map(device => [device.id, device]));
	const activeDeviceSince: number[] = [];
	for (const pathZoneId of pathZoneIds) {
		for (const origin of zones[pathZoneId]?.activeOrigins ?? []) {
			const [, type, deviceId, capabilityId] = origin.split(':');
			const device = devicesById.get(deviceId);
			if (type !== 'device' || device == null)
				continue;
			activeDeviceSince.push(capabilityLastUpdated(device, capabilityId) ?? 0);
		}
	}

	const inactiveDeviceSince = devices.flatMap(device => ZONE_ACTIVITY_CAPABILITIES
		.map(capabilityId => capabilityLastUpdated(device, capabilityId))
		.filter((lastUpdated): lastUpdated is number => lastUpdated !== null));

	// Answering 'inactive' because nothing is left to check would be wrong, so fail instead.
	if (remainingZones.length === 0 && inactiveDeviceSince.length === 0 && activeDeviceSince.length === 0)
		throw new Error(`No zones or devices are left to check in zone '${zone.name}' when ignoring the selected zones.`);

	const lastUpdated = (remainingZone: ExtendedZone): number => remainingZone.activeLastUpdated == null ? 0 : new Date(remainingZone.activeLastUpdated).getTime();
	const activeSince = [...remainingZones.filter(remainingZone => remainingZone.active).map(lastUpdated), ...activeDeviceSince];
	const remainingDeviceCount = devices.length;
	if (activeSince.length > 0)
		return { active: true, since: new Date(Math.min(...activeSince)), remainingZones, remainingDeviceCount };

	return { active: false, since: new Date(Math.max(...remainingZones.map(lastUpdated), ...inactiveDeviceSince)), remainingZones, remainingDeviceCount };
}
