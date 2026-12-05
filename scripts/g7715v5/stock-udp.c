#include <arpa/inet.h>
#include <errno.h>
#include <net/if.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

struct receiver {
	int socket;
	uint64_t packets;
	double deadline;
};

static double now(void)
{
	struct timespec stamp;
	clock_gettime(CLOCK_MONOTONIC, &stamp);
	return stamp.tv_sec + stamp.tv_nsec / 1e9;
}

static int endpoint(const char *interface, const char *address)
{
	int descriptor = socket(AF_INET, SOCK_DGRAM, 0);
	unsigned int index = if_nametoindex(interface);
	int capacity = 4 * 1024 * 1024;
	struct timeval timeout = { .tv_sec = 1 };
	struct sockaddr_in local = { .sin_family = AF_INET };

	inet_pton(AF_INET, address, &local.sin_addr);
	if (descriptor < 0 || setsockopt(descriptor, IPPROTO_IP, IP_BOUND_IF,
					       &index, sizeof(index)) ||
	    bind(descriptor, (struct sockaddr *)&local, sizeof(local))) {
		perror("endpoint");
		exit(1);
	}
	setsockopt(descriptor, SOL_SOCKET, SO_RCVBUF, &capacity, sizeof(capacity));
	setsockopt(descriptor, SOL_SOCKET, SO_SNDBUF, &capacity, sizeof(capacity));
	setsockopt(descriptor, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
	return descriptor;
}

static void *receive_packets(void *argument)
{
	struct receiver *receiver = argument;
	char payload[8192];
	while (now() < receiver->deadline) {
		if (recv(receiver->socket, payload, sizeof(payload), 0) > 0)
			receiver->packets++;
		else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)
			break;
	}
	return NULL;
}

int main(int argc, char **argv)
{
	if (argc != 7)
		return 2;
	int wireless = endpoint("en0", argv[1]);
	int wired = endpoint("en6", argv[2]);
	int sender = strcmp(argv[3], "up") ? wired : wireless;
	int listener = sender == wired ? wireless : wired;
	unsigned int rate = strtoul(argv[4], NULL, 10);
	unsigned int seconds = strtoul(argv[5], NULL, 10);
	unsigned int size = strtoul(argv[6], NULL, 10);
	struct sockaddr_in wireless_address, wired_address;
	socklen_t length = sizeof(wireless_address);
	char payload[8192] = {0};
	uint64_t sent = 0, errors = 0;
	pthread_t thread;
	struct receiver receiver = { .socket = listener };

	if (!rate || size < 8 || size > sizeof(payload))
		return 2;
	getsockname(wireless, (struct sockaddr *)&wireless_address, &length);
	getsockname(wired, (struct sockaddr *)&wired_address, &length);
	connect(wireless, (struct sockaddr *)&wired_address, sizeof(wired_address));
	send(wireless, payload, 8, 0);
	recvfrom(wired, payload, sizeof(payload), 0,
		 (struct sockaddr *)&wireless_address, &length);
	connect(wired, (struct sockaddr *)&wireless_address, length);
	send(wired, payload, 8, 0);
	recv(wireless, payload, sizeof(payload), 0);
	receiver.deadline = now() + seconds + 1;
	pthread_create(&thread, NULL, receive_packets, &receiver);
	double started = now();
	for (uint64_t sequence = 0; sequence < (uint64_t)rate * seconds; sequence++) {
		if (!(sequence % 32)) {
			double delay = started + (double)sequence / rate - now();
			if (delay > 0) {
				struct timespec pause = { .tv_sec = (time_t)delay,
					.tv_nsec = (long)((delay - (time_t)delay) * 1e9) };
				nanosleep(&pause, NULL);
			}
		}
		memcpy(payload, &sequence, sizeof(sequence));
		if (send(sender, payload, size, 0) == (ssize_t)size)
			sent++;
		else
			errors++;
	}
	double elapsed = now() - started;
	pthread_join(thread, NULL);
	printf("{\"sent\":%llu,\"received\":%llu,\"host_errors\":%llu,"
	       "\"seconds\":%.4f,\"target_pps\":%u,\"actual_sent_pps\":%.1f,"
	       "\"mbps\":%.2f,\"loss_pct\":%.4f}\n",
	       (unsigned long long)sent, (unsigned long long)receiver.packets,
	       (unsigned long long)errors, elapsed, rate, sent / elapsed,
	       receiver.packets * size * 8 / elapsed / 1e6,
	       sent ? 100.0 * (sent - receiver.packets) / sent : 0);
	close(wireless);
	close(wired);
	return 0;
}
